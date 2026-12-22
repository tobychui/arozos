package qemu

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// waitJob waits for the VM's job to finish and returns it.
func (env *testEnv) waitJob(t *testing.T, id string) JobInfo {
	t.Helper()
	var last *JobInfo
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		for _, s := range env.m.List() {
			if s.ID == id && s.Job != nil {
				last = s.Job
				if s.Job.Done {
					return *s.Job
				}
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("job of VM %s did not finish: %+v", id, last)
	return JobInfo{}
}

func (env *testEnv) snapshots(t *testing.T, id string) []SnapshotView {
	t.Helper()
	list, err := env.m.Snapshots(id)
	if err != nil {
		t.Fatal(err)
	}
	return list
}

func TestOfflineSnapshotRestoreAndDelete(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "Snap", OSType: "windows11", DiskGiB: 10}, "admin")
	dir := filepath.Join(env.base, "machines", "vm-"+cfg.ID)
	os.MkdirAll(filepath.Join(dir, "tpm"), 0700)
	os.WriteFile(filepath.Join(dir, "tpm", "tpm2-00.permall"), []byte("before"), 0600)

	snap, err := env.m.TakeSnapshot(cfg.ID, "  Fresh install ", "clean", "admin")
	if err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); j.Error != "" || j.Kind != JobSnapshot {
		t.Fatalf("take: %+v", j)
	}
	list := env.snapshots(t, cfg.ID)
	if len(list) != 1 || list[0].Name != "Fresh install" || list[0].Live || !list[0].Restorable || list[0].LiveRestore {
		t.Fatalf("snapshots: %+v", list)
	}
	if got := strings.Join(list[0].Images, ","); got != "disk0.qcow2,nvram.qcow2" {
		t.Errorf("images %s", got)
	}

	// Change the VM: more memory, a CD, a new disk and a new TPM state.
	d, _ := env.m.Get(cfg.ID)
	next := d.Config
	next.MemoryMiB = 8192
	next.CDROMs[0].VPath = "user:/w.iso"
	next.Network.Forwards = []PortForward{{Proto: "tcp", Bind: "0.0.0.0", HostPort: 3390, GuestPort: 3389}}
	if err := env.m.Update(cfg.ID, next, "admin"); err != nil {
		t.Fatal(err)
	}
	if _, err := env.m.AddDisk(cfg.ID, 5, BusSATA); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, "tpm", "tpm2-00.permall"), []byte("after"), 0600)

	if err := env.m.RestoreSnapshot(cfg.ID, snap.Tag, "admin"); err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); j.Error != "" || j.Kind != JobRestore {
		t.Fatalf("restore: %+v", j)
	}
	d, _ = env.m.Get(cfg.ID)
	c := d.Config
	if c.MemoryMiB != cfg.MemoryMiB || c.CDROMs[0].VPath != "user:/w.iso" || len(c.Network.Forwards) != 1 || c.Resume != "" {
		t.Errorf("restored config: mem %d cd %q fwd %v resume %q", c.MemoryMiB, c.CDROMs[0].VPath, c.Network.Forwards, c.Resume)
	}
	if len(c.Disks) != 2 || c.Disks[1].File != "disk1.qcow2" || c.Disks[1].Boot != 0 {
		t.Errorf("a disk added later stays: %+v", c.Disks)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "tpm", "tpm2-00.permall")); string(b) != "before" {
		t.Errorf("TPM state not restored: %q", b)
	}

	if err := env.m.DeleteSnapshot(cfg.ID, snap.Tag); err != nil {
		t.Fatal(err)
	}
	env.waitJob(t, cfg.ID)
	if list := env.snapshots(t, cfg.ID); len(list) != 0 {
		t.Errorf("deleted snapshot still listed: %+v", list)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "disk0.qcow2")); strings.Contains(string(b), snap.Tag) {
		t.Errorf("the image still holds the snapshot")
	}
	if _, err := os.Stat(filepath.Join(dir, snapshotsDir, snap.Tag)); err == nil {
		t.Errorf("the TPM copy should be gone")
	}
}

func TestLiveSnapshotAndResume(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "Live", OSType: "debian", DiskGiB: 10}, "admin")
	dir := filepath.Join(env.base, "machines", "vm-"+cfg.ID)
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	snap, err := env.m.TakeSnapshot(cfg.ID, "Running", "", "admin")
	if err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); j.Error != "" {
		t.Fatalf("live snapshot: %+v", j)
	}
	calls, _ := env.recorded(t, cfg.ID)
	if len(calls) != 1 || !strings.Contains(calls[0], `"vmstate":"disk0"`) || !strings.Contains(calls[0], `"devices":["disk0","fw-vars"]`) {
		t.Errorf("snapshot-save: %q", calls)
	}
	list := env.snapshots(t, cfg.ID)
	if len(list) != 1 || !list[0].Live || list[0].MemoryBytes != 1<<20 || !list[0].LiveRestore {
		t.Fatalf("live snapshot listed as %+v", list)
	}

	// Restored while running: QEMU loads it.
	if err := env.m.RestoreSnapshot(cfg.ID, snap.Tag, "admin"); err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); j.Error != "" {
		t.Fatalf("live restore: %+v", j)
	}
	if calls, _ = env.recorded(t, cfg.ID); len(calls) != 2 || !strings.HasPrefix(calls[1], "snapshot-load") {
		t.Errorf("snapshot-load: %q", calls)
	}

	// Restored while off: the next start continues from it, once.
	env.m.PowerOff(cfg.ID)
	env.waitState(t, cfg.ID, StateOff)
	if err := env.m.RestoreSnapshot(cfg.ID, snap.Tag, "admin"); err != nil {
		t.Fatal(err)
	}
	env.waitJob(t, cfg.ID)
	if d, _ := env.m.Get(cfg.ID); d.Config.Resume != snap.Tag || d.Status.Resume != snap.Tag {
		t.Fatalf("resume after an offline restore: %q", d.Config.Resume)
	}
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	launches := env.fake.launches
	if l := launches[len(launches)-1]; !strings.Contains(strings.Join(l.Args, " "), " -S") {
		t.Errorf("a start from a saved state begins paused: %v", l.Args)
	}
	calls, _ = env.recorded(t, cfg.ID)
	if len(calls) != 1 || !strings.HasPrefix(calls[0], "snapshot-load") || !strings.Contains(calls[0], `"tag":"`+snap.Tag+`"`) || !strings.Contains(calls[0], `"vmstate":"disk0"`) {
		t.Errorf("the start should load the snapshot: %q", calls)
	}
	if st := env.state(t, cfg.ID); st != StateRunning {
		t.Errorf("after loading the saved state the VM runs: %s", st)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, configFile)); strings.Contains(string(b), `"resume"`) {
		t.Errorf("the saved state is used once: %s", b)
	}
	env.m.PowerOff(cfg.ID)
	env.waitState(t, cfg.ID, StateOff)
	env.m.Start(cfg.ID, false)
	launches = env.fake.launches
	if l := launches[len(launches)-1]; strings.Contains(strings.Join(l.Args, " "), " -S") {
		t.Errorf("second start must boot fresh")
	}
	env.m.PowerOff(cfg.ID)
	env.waitState(t, cfg.ID, StateOff)

	// New hardware drops the saved state, and the snapshot no longer restores live.
	env.m.RestoreSnapshot(cfg.ID, snap.Tag, "admin")
	env.waitJob(t, cfg.ID)
	d, _ := env.m.Get(cfg.ID)
	next := d.Config
	next.MemoryMiB = 4096
	if err := env.m.Update(cfg.ID, next, "admin"); err != nil {
		t.Fatal(err)
	}
	if d, _ = env.m.Get(cfg.ID); d.Config.Resume != "" {
		t.Errorf("new memory size must discard the saved state")
	}
	env.m.Start(cfg.ID, false)
	if err := env.m.RestoreSnapshot(cfg.ID, snap.Tag, "admin"); err == nil || !strings.Contains(err.Error(), "hardware changed") {
		t.Errorf("live restore onto other hardware: %v", err)
	}

	// Deleting while running goes through QEMU.
	if err := env.m.DeleteSnapshot(cfg.ID, snap.Tag); err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); j.Error != "" {
		t.Fatalf("live delete: %+v", j)
	}
	calls, _ = env.recorded(t, cfg.ID)
	if len(calls) == 0 || !strings.HasPrefix(calls[len(calls)-1], "snapshot-delete") {
		t.Errorf("snapshot-delete: %q", calls)
	}
}

func TestSnapshotRefusals(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "VM", OSType: "linux", DiskGiB: 10}, "admin")
	dir := filepath.Join(env.base, "machines", "vm-"+cfg.ID)
	for _, name := range []string{"", strings.Repeat("x", 81), "bad\x01name"} {
		if _, err := env.m.TakeSnapshot(cfg.ID, name, "", "admin"); err == nil {
			t.Errorf("name %q must be refused", name)
		}
	}
	off, _ := env.m.TakeSnapshot(cfg.ID, "Off", "", "admin")
	env.waitJob(t, cfg.ID)
	if err := env.m.RestoreSnapshot(cfg.ID, "s-00000000", "admin"); err == nil {
		t.Errorf("an unknown snapshot must fail")
	}

	// A snapshot taken while off cannot be loaded into the running VM.
	env.m.Start(cfg.ID, false)
	if err := env.m.RestoreSnapshot(cfg.ID, off.Tag, "admin"); err == nil || !strings.Contains(err.Error(), "power the VM off") {
		t.Errorf("offline snapshot restored live: %v", err)
	}
	env.m.PowerOff(cfg.ID)
	env.waitState(t, cfg.ID, StateOff)

	// A disk that lost the snapshot makes it unrestorable.
	os.WriteFile(filepath.Join(dir, "disk0.qcow2"), []byte("qcow2 disk"), 0640)
	if list := env.snapshots(t, cfg.ID); list[0].Restorable || len(list[0].Missing) != 1 {
		t.Errorf("missing image: %+v", list[0])
	}
	if err := env.m.RestoreSnapshot(cfg.ID, off.Tag, "admin"); err == nil || !strings.Contains(err.Error(), "no longer") {
		t.Errorf("restore with a missing image: %v", err)
	}

	// Raw disks have no internal snapshots.
	d, _ := env.m.Get(cfg.ID)
	os.WriteFile(filepath.Join(dir, "old.img"), []byte("raw"), 0640)
	e, _ := env.m.entry(cfg.ID)
	c := d.Config
	c.Disks = append(c.Disks, DiskConfig{File: "old.img", Bus: BusSATA})
	env.m.commit(e, dir, c)
	if _, err := env.m.TakeSnapshot(cfg.ID, "Raw", "", "admin"); err == nil || !strings.Contains(err.Error(), "raw") {
		t.Errorf("raw disk: %v", err)
	}
}

func TestHardwareKey(t *testing.T) {
	base := &VMConfig{Arch: ArchX86, Machine: "pc-q35-7.2", CPU: CPUConfig{Cores: 2, Model: "host"}, MemoryMiB: 2048,
		Firmware: FirmwareUEFI, Disks: []DiskConfig{{File: "disk0.qcow2", Bus: BusVirtio}},
		CDROMs: []CDROMConfig{{Bus: BusSATA}}, Network: NetworkConfig{Enabled: true, Model: NICVirtio}}
	same := []func(c *VMConfig){
		func(c *VMConfig) { c.Name = "Other" },
		func(c *VMConfig) { c.CDROMs[0].VPath = "user:/x.iso" },
		func(c *VMConfig) { c.Network.Forwards = []PortForward{{Proto: "tcp", HostPort: 2222, GuestPort: 22}} },
		func(c *VMConfig) { c.Autostart = true },
	}
	changed := []func(c *VMConfig){
		func(c *VMConfig) { c.MemoryMiB = 4096 },
		func(c *VMConfig) { c.CPU.Cores = 4 },
		func(c *VMConfig) { c.Disks = append(c.Disks, DiskConfig{File: "disk1.qcow2", Bus: BusSATA}) },
		func(c *VMConfig) { c.CDROMs = nil },
		func(c *VMConfig) { c.Network.Model = NICE1000e },
		func(c *VMConfig) { c.TPM = true },
	}
	key := hardwareKey(base)
	for i, f := range same {
		c := base.Clone()
		f(c)
		if hardwareKey(c) != key {
			t.Errorf("same[%d] changed the key", i)
		}
	}
	for i, f := range changed {
		c := base.Clone()
		f(c)
		if hardwareKey(c) == key {
			t.Errorf("changed[%d] kept the key", i)
		}
	}
}
