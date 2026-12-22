package qemu

import (
	"archive/tar"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// tarNames lists the entries of a tar file in order.
func tarNames(t *testing.T, file string) ([]string, map[string][]byte) {
	t.Helper()
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	names, data := []string{}, map[string][]byte{}
	tr := tar.NewReader(f)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, h.Name)
		data[h.Name], _ = io.ReadAll(tr)
	}
	return names, data
}

// writeTar writes a tar with the given entries; a value starting with
// "link:" becomes a symbolic link.
func writeTar(t *testing.T, file string, entries [][2]string) {
	t.Helper()
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for _, e := range entries {
		if strings.HasPrefix(e[1], "link:") {
			tw.WriteHeader(&tar.Header{Name: e[0], Typeflag: tar.TypeSymlink, Linkname: strings.TrimPrefix(e[1], "link:")})
			continue
		}
		tw.WriteHeader(&tar.Header{Name: e[0], Mode: 0644, Size: int64(len(e[1])), Typeflag: tar.TypeReg})
		tw.Write([]byte(e[1]))
	}
	tw.Close()
	os.WriteFile(file, b.Bytes(), 0644)
}

func (env *testEnv) vmDir(id string) string {
	e, _ := env.m.entry(id)
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.dir
}

func TestCloneVM(t *testing.T) {
	env := newTestEnv(t)
	src, _ := env.m.Create(CreateRequest{Name: "Windows", OSType: "windows11", DiskGiB: 10, ISO: "user:/w.iso",
		Forwards: []PortForward{{Proto: "tcp", Bind: "0.0.0.0", HostPort: 3390, GuestPort: 3389}}}, "admin")
	dir := env.vmDir(src.ID)
	os.MkdirAll(filepath.Join(dir, "tpm"), 0700)
	os.WriteFile(filepath.Join(dir, "tpm", "tpm2-00.permall"), []byte("tpm"), 0600)
	env.m.TakeSnapshot(src.ID, "Before", "", "admin")
	env.waitJob(t, src.ID)

	gate := make(chan struct{})
	env.fake.convertGate = gate
	n, err := env.m.Clone(src.ID, CloneRequest{}, "bob")
	if err != nil {
		t.Fatal(err)
	}
	// Listed at once, busy, and the source cannot start meanwhile.
	listed := false
	for _, s := range env.m.List() {
		if s.ID == n.ID && s.Job != nil && s.Job.Kind == JobBuild && s.Job.Name == "Windows" {
			listed = true
		}
	}
	if !listed {
		t.Errorf("the clone should be listed with its job")
	}
	if err := env.m.Start(src.ID, false); err == nil || !strings.Contains(err.Error(), "copied") {
		t.Errorf("start during a clone: %v", err)
	}
	if err := env.m.Start(n.ID, false); err == nil {
		t.Errorf("the clone cannot start before it is written")
	}
	close(gate)
	if j := env.waitJob(t, src.ID); j.Error != "" || j.Kind != JobClone {
		t.Fatalf("clone job: %+v", j)
	}
	env.waitJob(t, n.ID)

	d, err := env.m.Get(n.ID)
	if err != nil {
		t.Fatal(err)
	}
	c := d.Config
	if c.Name != "Windows (copy)" || c.ID == src.ID || c.UUID == src.UUID || c.Network.MAC == src.Network.MAC ||
		len(c.Network.Forwards) != 0 || c.CreatedBy != "bob" || c.CDROMs[0].VPath != "user:/w.iso" {
		t.Errorf("clone definition: %+v", c)
	}
	ndir := d.Folder
	if filepath.Base(ndir) != "vm-"+n.ID {
		t.Errorf("clone folder %s", ndir)
	}
	b, _ := os.ReadFile(filepath.Join(ndir, "disk0.qcow2"))
	if strings.Contains(string(b), "snap:") {
		t.Errorf("snapshots must not be copied: %q", b)
	}
	if !fileExists(filepath.Join(ndir, nvramFile)) || !fileExists(filepath.Join(ndir, "tpm", "tpm2-00.permall")) {
		t.Errorf("nvram or TPM state missing in the clone")
	}
	if list := env.snapshots(t, n.ID); len(list) != 0 {
		t.Errorf("clone snapshots: %+v", list)
	}
	// Both can run at once: the clone has no forwards to collide.
	if err := env.m.Start(src.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := env.m.Start(n.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := env.m.Clone(src.ID, CloneRequest{}, "bob"); err == nil {
		t.Errorf("a running VM must not be cloned")
	}
	if partial, _ := filepath.Glob(filepath.Join(env.base, "machines", partialPrefix+"*")); len(partial) != 0 {
		t.Errorf("partial folders left: %v", partial)
	}
}

func TestExportImportBundle(t *testing.T) {
	env := newTestEnv(t)
	src, _ := env.m.Create(CreateRequest{Name: "Server", OSType: "debian", DiskGiB: 10, ISO: "user:/d.iso"}, "admin")
	dir := env.vmDir(src.ID)
	os.MkdirAll(filepath.Join(dir, "tpm"), 0700)
	os.WriteFile(filepath.Join(dir, "tpm", "state"), []byte("tpm"), 0600)
	snap, _ := env.m.TakeSnapshot(src.ID, "Base", "", "admin")
	env.waitJob(t, src.ID)
	os.MkdirAll(filepath.Join(env.base, "exports"), 0755)

	vout, err := env.m.Export(src.ID, ExportRequest{Format: FormatBundle, Folder: "user:/exports"}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	j := env.waitJob(t, src.ID)
	if j.Error != "" || j.Result != "user:/exports/Server.arozvm" || vout != j.Result {
		t.Fatalf("export: %+v %s", j, vout)
	}
	file := filepath.Join(env.base, "exports", "Server.arozvm")
	names, _ := tarNames(t, file)
	sort.Strings(names)
	want := []string{"arozvm.json", "disk0.qcow2", "nvram.qcow2", "snapshots.json", "tpm/state", "vm.json"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Errorf("bundle entries %v", names)
	}
	// A second export does not overwrite the first.
	env.m.Export(src.ID, ExportRequest{Format: FormatBundle, Folder: "user:/exports"}, "admin")
	if j := env.waitJob(t, src.ID); j.Result != "user:/exports/Server (2).arozvm" {
		t.Errorf("second export: %+v", j)
	}

	env.files["user:/exports/Server.arozvm"] = file
	cfg, warnings, err := env.m.ImportVM(ImportRequest{VPath: "user:/exports/Server.arozvm", Name: "Server 2"}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); j.Error != "" {
		t.Fatalf("import: %+v", j)
	}
	if cfg.ID == src.ID || cfg.UUID == src.UUID || cfg.Network.MAC == src.Network.MAC || cfg.Name != "Server 2" || len(warnings) != 0 {
		t.Errorf("imported identity: %+v %v", cfg, warnings)
	}
	d, _ := env.m.Get(cfg.ID)
	if d.Config.CDROMs[0].VPath != "user:/d.iso" || filepath.Base(d.Folder) != "vm-"+cfg.ID {
		t.Errorf("imported VM: %+v in %s", d.Config.CDROMs, d.Folder)
	}
	list := env.snapshots(t, cfg.ID)
	if len(list) != 1 || list[0].Tag != snap.Tag || !list[0].Restorable {
		t.Errorf("snapshots travel with a bundle: %+v", list)
	}
	if b, _ := os.ReadFile(filepath.Join(d.Folder, "tpm", "state")); string(b) != "tpm" {
		t.Errorf("TPM state: %q", b)
	}
	if err := env.m.Start(cfg.ID, true); err != nil {
		t.Fatal(err)
	}
}

func TestImportRefusesUnsafePackages(t *testing.T) {
	env := newTestEnv(t)
	tmp := t.TempDir()
	vmjson := func(arch string) string {
		return `{"id":"0badc0de","uuid":"11111111-2222-4333-8444-555555555555","name":"X","osType":"linux","arch":"` + arch +
			`","machine":"pc-q35-7.2","cpu":{"cores":1,"model":"host"},"memoryMiB":512,"firmware":"bios","display":{"adapter":"std"},` +
			`"disks":[{"file":"disk0.qcow2","bus":"virtio","boot":1}],"cdroms":[],"network":{"enabled":false,"mode":"nat","model":"virtio-net-pci","mac":"52:54:00:00:00:01","forwards":[]}}`
	}
	cases := []struct {
		name    string
		entries [][2]string
		want    string
	}{
		{"not-a-tar", nil, "not a VM package"},
		{"link", [][2]string{{"vm.json", vmjson(ArchX86)}, {"disk0.qcow2", "link:/etc/shadow"}}, "link"},
		{"escape", [][2]string{{"vm.json", vmjson(ArchX86)}, {"../evil", "x"}}, "unsafe"},
		{"extra", [][2]string{{"vm.json", vmjson(ArchX86)}, {"disk0.qcow2", "qcow2"}, {"run.sh", "x"}}, "unexpected file"},
		{"missing-disk", [][2]string{{"vm.json", vmjson(ArchX86)}}, "lacks the disk"},
		{"arch", [][2]string{{"vm.json", vmjson(ArchARM64)}, {"disk0.qcow2", "qcow2"}}, "this server is"},
		{"neither", [][2]string{{"readme.txt", "hello"}}, "neither"},
		{"two-vms", [][2]string{{"a.ovf", `<Envelope><VirtualSystemCollection/></Envelope>`}}, "several"},
	}
	for _, tc := range cases {
		file := filepath.Join(tmp, tc.name+".arozvm")
		if tc.entries == nil {
			os.WriteFile(file, []byte("this is not a tar file at all, just text that goes on for a while"), 0644)
		} else {
			writeTar(t, file, tc.entries)
		}
		env.files["user:/"+tc.name] = file
		if _, _, err := env.m.ImportVM(ImportRequest{VPath: "user:/" + tc.name}, "admin"); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v, want %q", tc.name, err, tc.want)
		}
	}

	// A disk naming another file is only found once extracted: the job fails and leaves nothing.
	file := filepath.Join(tmp, "backed.arozvm")
	writeTar(t, file, [][2]string{{"vm.json", vmjson(ArchX86)}, {"disk0.qcow2", "ref:/etc/shadow\n"}})
	env.files["user:/backed"] = file
	cfg, _, err := env.m.ImportVM(ImportRequest{VPath: "user:/backed"}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); !strings.Contains(j.Error, "refers to other files") {
		t.Errorf("backed disk: %+v", j)
	}
	// Listed with its error until deleted, and it cannot start.
	if err := env.m.Start(cfg.ID, false); err != errBroken {
		t.Errorf("start of a failed import: %v", err)
	}
	if err := env.m.Delete(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	if left, _ := filepath.Glob(filepath.Join(env.base, "machines", "*")); len(left) != 0 {
		t.Errorf("a failed import left %v", left)
	}
}

func TestOVARoundTrip(t *testing.T) {
	env := newTestEnv(t)
	src, _ := env.m.Create(CreateRequest{Name: "Ubuntu Desktop", OSType: "ubuntu", DiskGiB: 10, Cores: 2, MemoryMiB: 3072}, "admin")
	env.m.AddDisk(src.ID, 5, BusVirtio)
	os.MkdirAll(filepath.Join(env.base, "out"), 0755)
	if _, err := env.m.Export(src.ID, ExportRequest{Format: FormatOVA, Folder: "user:/out"}, "admin"); err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, src.ID); j.Error != "" {
		t.Fatalf("OVA export: %+v", j)
	}
	file := filepath.Join(env.base, "out", "Ubuntu Desktop.ova")
	names, data := tarNames(t, file)
	if len(names) != 3 || names[0] != "Ubuntu Desktop.ovf" || names[1] != "Ubuntu Desktop-disk1.vmdk" {
		t.Fatalf("OVA entries %v", names)
	}
	if got := env.fake.converts[len(env.fake.converts)-1]; !strings.HasSuffix(got, "("+OutVMDKStream+")") {
		t.Errorf("disks are written as stream VMDK: %s", got)
	}
	info, err := parseOVF(data[names[0]])
	if err != nil {
		t.Fatal(err)
	}
	if info.CPUs != 2 || info.MemoryMiB != 3072 || !info.EFI || len(info.Disks) != 2 || info.Disks[0].Capacity != 20<<30 || guessOVFOS(info.OSText) != "ubuntu" {
		t.Errorf("OVF read back: %+v", info)
	}
	if dir := env.vmDir(src.ID); len(mustGlob(t, filepath.Join(dir, ".export-*"))) != 0 {
		t.Errorf("the export left its temporary folder")
	}

	env.files["user:/out/u.ova"] = file
	cfg, _, err := env.m.ImportVM(ImportRequest{VPath: "user:/out/u.ova", Start: true}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if j := env.waitJob(t, cfg.ID); j.Error != "" {
		t.Fatalf("OVA import: %+v", j)
	}
	env.waitState(t, cfg.ID, StateRunning)
	d, _ := env.m.Get(cfg.ID)
	c := d.Config
	if c.OSType != "ubuntu" || c.CPU.Cores != 2 || c.MemoryMiB != 3072 || c.Firmware != FirmwareUEFI || len(c.Disks) != 2 ||
		c.Disks[0].Boot != 1 || c.Disks[1].File != "disk1.qcow2" || !fileExists(filepath.Join(d.Folder, nvramFile)) {
		t.Errorf("OVA import: %+v", c)
	}
	if left := mustGlob(t, filepath.Join(d.Folder, "import-*")); len(left) != 0 {
		t.Errorf("extracted images left: %v", left)
	}
}

func mustGlob(t *testing.T, pattern string) []string {
	t.Helper()
	m, err := filepath.Glob(pattern)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestParseOVF(t *testing.T) {
	vbox := `<?xml version="1.0"?>
<Envelope ovf:version="1.0" xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1" xmlns:rasd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_ResourceAllocationSettingData" xmlns:vbox="http://www.virtualbox.org/ovf/machine">
  <References><File ovf:id="file1" ovf:href="Win11-disk001.vmdk"/></References>
  <DiskSection><Disk ovf:capacity="64" ovf:capacityAllocationUnits="byte * 2^30" ovf:diskId="vmdisk1" ovf:fileRef="file1"/></DiskSection>
  <VirtualSystem ovf:id="Win11">
    <OperatingSystemSection ovf:id="1"><Description>Windows11_64</Description><vbox:OSType ovf:required="false">Windows11_64</vbox:OSType></OperatingSystemSection>
    <VirtualHardwareSection>
      <Item><rasd:ResourceType>3</rasd:ResourceType><rasd:VirtualQuantity>4</rasd:VirtualQuantity></Item>
      <Item><rasd:AllocationUnits>byte * 2^30</rasd:AllocationUnits><rasd:ResourceType>4</rasd:ResourceType><rasd:VirtualQuantity>8</rasd:VirtualQuantity></Item>
      <Item><rasd:ResourceType>10</rasd:ResourceType></Item>
      <Item><rasd:HostResource>/disk/vmdisk1</rasd:HostResource><rasd:ResourceType>17</rasd:ResourceType></Item>
    </VirtualHardwareSection>
    <vbox:Machine ovf:required="false"><Hardware><Firmware type="EFI"/></Hardware></vbox:Machine>
  </VirtualSystem>
</Envelope>`
	info, err := parseOVF([]byte(vbox))
	if err != nil {
		t.Fatal(err)
	}
	if info.Name != "Win11" || info.CPUs != 4 || info.MemoryMiB != 8192 || !info.EFI || !info.Network ||
		len(info.Disks) != 1 || info.Disks[0].File != "Win11-disk001.vmdk" || info.Disks[0].Capacity != 64<<30 || guessOVFOS(info.OSText) != "windows11" {
		t.Errorf("VirtualBox OVF: %+v", info)
	}

	vmware := `<Envelope xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1" xmlns:vmw="http://www.vmware.com/schema/ovf">
  <References><File ovf:href="disk.vmdk" ovf:id="f1" ovf:compression="gzip"/></References>
  <DiskSection><Disk ovf:diskId="d1" ovf:fileRef="f1" ovf:capacity="8589934592"/></DiskSection>
  <VirtualSystem ovf:id="vm"><Name>Old</Name></VirtualSystem></Envelope>`
	if _, err := parseOVF([]byte(vmware)); err == nil || !strings.Contains(err.Error(), "compressed") {
		t.Errorf("gzip OVA: %v", err)
	}
	unsafe := strings.Replace(vbox, "Win11-disk001.vmdk", "../../etc/passwd", 1)
	if _, err := parseOVF([]byte(unsafe)); err == nil || !strings.Contains(err.Error(), "unsafe") {
		t.Errorf("unsafe disk name: %v", err)
	}
	if _, err := parseOVF([]byte("<Envelope>")); err == nil {
		t.Errorf("broken XML must fail")
	}

	for text, want := range map[string]string{
		"Windows10_64": "windows10", "windows9_64Guest": "windows10", "windows11_64Guest": "windows11",
		"Ubuntu_64": "ubuntu", "debian11_64Guest": "debian", "Fedora_64": "fedora", "centos8_64Guest": "linux",
		"RedHat_64": "linux", "FreeBSD_64": "other", "": "other",
	} {
		if got := guessOVFOS(text); got != want {
			t.Errorf("guessOVFOS(%q) = %s, want %s", text, got, want)
		}
	}
	for u, want := range map[string]int64{"byte * 2^20": 1 << 20, "MegaBytes": 1 << 20, "byte * 2^30": 1 << 30, "": 1, "furlongs": 0} {
		if got := unitScale(u); got != want {
			t.Errorf("unitScale(%q) = %d", u, got)
		}
	}
}

func TestEngineSettings(t *testing.T) {
	env := newTestEnv(t)
	if s := env.m.Settings(); s != DefaultEngineSettings {
		t.Errorf("defaults: %+v", s)
	}
	for _, bad := range []EngineSettings{
		{ShutdownWait: 5, HostReserveMiB: 1024},
		{ShutdownWait: 60, HostReserveMiB: 100},
		{ShutdownWait: 60, HostReserveMiB: 1024, AutostartDelay: -1},
		{ShutdownWait: 60, HostReserveMiB: 16384}, // all the fake host has
	} {
		if err := env.m.SetSettings(bad); err == nil {
			t.Errorf("%+v must be refused", bad)
		}
	}
	good := EngineSettings{StopWithArozOS: true, ShutdownWait: 120, HostReserveMiB: 8192, AutostartDelay: 0}
	if err := env.m.SetSettings(good); err != nil {
		t.Fatal(err)
	}
	// The reserve limits what VMs may take: 16 GB host, 8 GB kept.
	cfg, _ := env.m.Create(CreateRequest{Name: "Big", OSType: "linux", DiskGiB: -1, MemoryMiB: 10240}, "admin")
	if err := env.m.Start(cfg.ID, false); err == nil || !strings.Contains(err.Error(), "8192 MB stay free") {
		t.Errorf("reserve: %v", err)
	}
	m2, err := NewManager(env.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer m2.Close(false, 0)
	if s := m2.Settings(); s != good {
		t.Errorf("settings after a restart: %+v", s)
	}
}

func TestFolderInUseAndVanishedVMs(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "Busy", OSType: "linux", DiskGiB: 10}, "admin")
	dir := env.vmDir(cfg.ID)
	lib := filepath.Dir(dir)
	if _, busy := env.m.FolderInUse(dir); busy {
		t.Errorf("a stopped VM's folder is free")
	}
	env.m.Start(cfg.ID, false)
	for _, p := range []string{dir, filepath.Join(dir, "disk0.qcow2"), lib, env.base} {
		if name, busy := env.m.FolderInUse(p); !busy || name != "Busy" {
			t.Errorf("%s should be in use", p)
		}
	}
	if _, busy := env.m.FolderInUse(filepath.Join(env.base, "elsewhere")); busy {
		t.Errorf("an unrelated folder is free")
	}
	// Added libraries are protected whatever their VMs do; the default one is not a user folder.
	extra := filepath.Join(env.base, "disk2", "VMs")
	os.MkdirAll(extra, 0755)
	if _, err := env.m.AddLibrary("Big disk", "user:/disk2/VMs", "admin"); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]bool{extra: true, filepath.Dir(extra): true, filepath.Join(extra, "x"): false, lib: false} {
		if name, got := env.m.LibraryAt(p); got != want || (got && name != "Big disk") {
			t.Errorf("LibraryAt(%s) = %q %v, want %v", p, name, got, want)
		}
	}
	env.m.PowerOff(cfg.ID)
	env.waitState(t, cfg.ID, StateOff)

	// A stopped VM whose folder was deleted outside the VM Manager disappears from the list.
	os.RemoveAll(dir)
	for _, s := range env.m.List() {
		if s.ID == cfg.ID {
			t.Errorf("a VM without its folder must not be listed")
		}
	}
	if _, err := env.m.Get(cfg.ID); err == nil {
		t.Errorf("a forgotten VM is gone")
	}
}

func TestPartialFoldersRemovedAtBoot(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "VM", OSType: "linux", DiskGiB: 10}, "admin")
	lib := filepath.Join(env.base, "machines")
	os.MkdirAll(filepath.Join(lib, partialPrefix+"deadbeef"), 0750)
	os.MkdirAll(filepath.Join(env.vmDir(cfg.ID), ".export-1234"), 0750)
	m2, err := NewManager(env.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer m2.Close(false, 0)
	if left := mustGlob(t, filepath.Join(lib, partialPrefix+"*")); len(left) != 0 {
		t.Errorf("partial folder kept: %v", left)
	}
	if left := mustGlob(t, filepath.Join(env.vmDir(cfg.ID), ".export-*")); len(left) != 0 {
		t.Errorf("export leftovers kept: %v", left)
	}
}
