package qemu

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAddResizeRemoveDisk(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "VM", OSType: "debian", DiskGiB: 10}, "admin")
	dir := filepath.Join(env.base, "machines", "vm-"+cfg.ID)

	d, err := env.m.AddDisk(cfg.ID, 5, BusVirtio)
	if err != nil || d.File != "disk1.qcow2" || !fileExists(filepath.Join(dir, "disk1.qcow2")) {
		t.Fatalf("add disk: %+v %v", d, err)
	}
	if _, err := env.m.AddDisk(cfg.ID, 0, BusVirtio); err == nil {
		t.Errorf("a 0 GB disk must be refused")
	}
	if _, err := env.m.AddDisk(cfg.ID, 5, "floppy"); err == nil {
		t.Errorf("an unknown bus must be refused")
	}
	if fileExists(filepath.Join(dir, "disk2.qcow2")) {
		t.Errorf("a refused disk must leave no file")
	}

	// disk1 is "size:" free, so the fake reports 20 GB: growing to 30 works, 10 does not.
	if err := env.m.ResizeDisk(cfg.ID, "disk1.qcow2", 30); err != nil {
		t.Fatal(err)
	}
	if len(env.fake.resizes) != 1 || env.fake.resizes[0] != "disk1.qcow2 qcow2 32212254720" {
		t.Errorf("offline resize: %q", env.fake.resizes)
	}
	if err := env.m.ResizeDisk(cfg.ID, "disk1.qcow2", 10); err == nil || !strings.Contains(err.Error(), "only grow") {
		t.Errorf("shrinking must be refused: %v", err)
	}

	// While running: resize goes to QEMU, add and remove are refused.
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := env.m.ResizeDisk(cfg.ID, "disk0.qcow2", 40); err != nil {
		t.Fatal(err)
	}
	calls, _ := env.recorded(t, cfg.ID)
	if len(calls) != 1 || !strings.Contains(calls[0], `"node-name":"disk0"`) || !strings.Contains(calls[0], `"size":42949672960`) {
		t.Errorf("live resize: %q", calls)
	}
	if _, err := env.m.AddDisk(cfg.ID, 5, BusVirtio); err == nil {
		t.Errorf("adding a disk to a running VM must be refused")
	}
	if err := env.m.RemoveDisk(cfg.ID, "disk1.qcow2", false); err == nil {
		t.Errorf("removing a disk of a running VM must be refused")
	}
	env.m.PowerOff(cfg.ID)
	env.waitState(t, cfg.ID, StateOff)

	if err := env.m.RemoveDisk(cfg.ID, "disk1.qcow2", true); err != nil {
		t.Fatal(err)
	}
	if !fileExists(filepath.Join(dir, "disk1.qcow2")) {
		t.Errorf("keep leaves the file")
	}
	if err := env.m.RemoveDisk(cfg.ID, "disk0.qcow2", false); err != nil {
		t.Fatal(err)
	}
	if fileExists(filepath.Join(dir, "disk0.qcow2")) {
		t.Errorf("the removed disk file should be gone")
	}
	if dd, _ := env.m.Get(cfg.ID); len(dd.Config.Disks) != 0 {
		t.Errorf("disks left: %+v", dd.Config.Disks)
	}
	if err := env.m.RemoveDisk(cfg.ID, "nope.qcow2", false); err == nil {
		t.Errorf("an unknown disk must fail")
	}
}

func TestImportDisk(t *testing.T) {
	env := newTestEnv(t)
	src := filepath.Join(t.TempDir(), "old.vmdk")
	os.WriteFile(src, []byte("size:1073741824\nref:"+src+"\n"), 0644) // a monolithic VMDK names itself
	env.files["user:/old.vmdk"] = src
	cfg, _ := env.m.Create(CreateRequest{Name: "Imported", OSType: "linux", DiskGiB: -1, ISO: "user:/x.iso"}, "admin")

	gate := make(chan struct{})
	env.fake.convertGate = gate
	file, err := env.m.ImportDisk(cfg.ID, "user:/old.vmdk", BusSATA, "admin", true)
	if err != nil || file != "disk0.qcow2" {
		t.Fatalf("import: %q %v", file, err)
	}
	// While it runs: progress shows, the VM cannot start or change.
	eventually(t, 2*time.Second, "progress", func() bool {
		for _, s := range env.m.List() {
			if s.ID == cfg.ID && s.Job != nil && s.Job.Progress == 10 && !s.Job.Done {
				return true
			}
		}
		return false
	})
	if err := env.m.Start(cfg.ID, false); err == nil || !strings.Contains(err.Error(), "import") {
		t.Errorf("start during an import: %v", err)
	}
	if err := env.m.Delete(cfg.ID, false); err == nil {
		t.Errorf("delete during an import must be refused")
	}
	close(gate)

	// Done: the disk is attached, boots first, and the VM was started as asked.
	env.waitState(t, cfg.ID, StateRunning)
	d, _ := env.m.Get(cfg.ID)
	if len(d.Config.Disks) != 1 || d.Config.Disks[0].Boot != 1 || d.Config.CDROMs[0].Boot != 2 || d.Status.Job == nil || !d.Status.Job.Done || d.Status.Job.Progress != 100 {
		t.Errorf("after import: disks %+v cds %+v job %+v", d.Config.Disks, d.Config.CDROMs, d.Status.Job)
	}
}

func TestImportRefusals(t *testing.T) {
	env := newTestEnv(t)
	dir := t.TempDir()
	write := func(name, content string) string {
		p := filepath.Join(dir, name)
		os.WriteFile(p, []byte(content), 0644)
		env.files["user:/"+name] = p
		return "user:/" + name
	}
	backed := write("child.qcow2", "ref:"+filepath.Join(dir, "secret")+"\n")
	split := write("split.vmdk", "ref:"+filepath.Join(dir, "split-s001.vmdk")+"\n")
	odd := write("disk.dmg", "data")
	junk := write("junk.img", "notimage")
	cfg, _ := env.m.Create(CreateRequest{Name: "VM", OSType: "linux", DiskGiB: -1}, "admin")
	tests := []struct {
		vpath, want string
	}{
		{backed, "refers to other files"},
		{split, "refers to other files"},
		{odd, "cannot be imported"},
		{junk, "not a disk image"},
	}
	for _, tt := range tests {
		if _, err := env.m.ImportDisk(cfg.ID, tt.vpath, BusSATA, "admin", false); err == nil || !strings.Contains(err.Error(), tt.want) {
			t.Errorf("import %s: %v, want %q", tt.vpath, err, tt.want)
		}
	}
	if fileExists(filepath.Join(env.base, "machines", "vm-"+cfg.ID, "disk0.qcow2")) {
		t.Errorf("a refused import must leave no disk")
	}
}

func TestLiveMediaAndDriverDiscs(t *testing.T) {
	env := newTestEnv(t)
	os.WriteFile(filepath.Join(env.base, "drivers", "virtio-win.iso"), []byte("drivers"), 0644)
	if h := env.m.RefreshHost(); len(h.DriverDiscs) != 1 || h.DriverDiscs[0] != "virtio-win.iso" {
		t.Errorf("driver discs: %v", h.DriverDiscs)
	}
	cfg, _ := env.m.Create(CreateRequest{Name: "Win", OSType: "windows10", DiskGiB: 1}, "admin")
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := env.m.SetMedia(cfg.ID, 0, DriversPrefix+"virtio-win.iso", "admin"); err != nil {
		t.Fatal(err)
	}
	calls, _ := env.recorded(t, cfg.ID)
	joined := strings.Join(calls, "\n")
	if !strings.HasPrefix(calls[0], `add-fd {"opaque":"cd0"}`) || !strings.Contains(joined, `"filename":"/dev/fdset/1"`) || !strings.Contains(joined, "remove-fd") {
		t.Errorf("live disc change: %q", calls)
	}
	d, _ := env.m.Get(cfg.ID)
	if d.Config.CDROMs[0].VPath != DriversPrefix+"virtio-win.iso" || d.Config.CDROMs[0].Owner != "" {
		t.Errorf("driver disc saved as %+v", d.Config.CDROMs[0])
	}

	n := len(calls)
	if err := env.m.SetMedia(cfg.ID, 0, "", "admin"); err != nil {
		t.Fatal(err)
	}
	calls, _ = env.recorded(t, cfg.ID)
	if len(calls) != n+1 || !strings.HasPrefix(calls[n], `eject {"force":true,"id":"cd0"}`) {
		t.Errorf("eject: %q", calls[n:])
	}

	// The settings dialog changes discs of a running VM through Update.
	d, _ = env.m.Get(cfg.ID)
	next := d.Config
	next.CDROMs[0].VPath = "user:/w.iso"
	if err := env.m.Update(cfg.ID, next, "bob"); err != nil {
		t.Fatalf("disc change through update: %v", err)
	}
	if d, _ = env.m.Get(cfg.ID); d.Config.CDROMs[0].Owner != "bob" {
		t.Errorf("the new disc belongs to bob: %+v", d.Config.CDROMs[0])
	}

	for _, bad := range []string{DriversPrefix + "../etc/passwd", DriversPrefix + "missing.iso", "user:/gone.iso"} {
		if err := env.m.SetMedia(cfg.ID, 0, bad, "admin"); err == nil {
			t.Errorf("disc %q must be refused", bad)
		}
	}
	if err := env.m.SetMedia(cfg.ID, 3, "", "admin"); err == nil {
		t.Errorf("a missing drive must be refused")
	}
}
