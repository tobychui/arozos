//go:build darwin

package macinfo

import (
	"strings"
	"sync"
	"testing"
	"unsafe"

	"github.com/ebitengine/purego"
)

func open(t *testing.T) Host {
	t.Helper()
	h, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestHostRegistry(t *testing.T) {
	h := open(t)
	platform := h.Services("IOPlatformExpertDevice", "model", "IOPlatformSerialNumber")
	if len(platform) != 1 || platform[0].Text("model") == "" || platform[0].ID == 0 || !strings.HasPrefix(platform[0].Path, "IOService:/") {
		t.Fatalf("platform: %d entries", len(platform))
	}
	if got := h.Services("NoSuchClassOfDevice"); got != nil {
		t.Errorf("a class that does not exist has %d entries", len(got))
	}
	if e, ok := h.At("IODeviceTree:/", "model"); !ok || e.Text("model") != platform[0].Text("model") {
		t.Errorf("the device tree tells another model: %q", e.Text("model"))
	}
	if _, ok := h.At("IODeviceTree:/nothing-here"); ok {
		t.Error("found an entry that does not exist")
	}
	media := h.Services("IOMedia", "BSD Name", "Size", "Whole")
	if len(media) == 0 {
		t.Skip("no disks")
	}
	for _, m := range media {
		size, _ := m.Uint("Size")
		up, ok := h.Parent(m)
		if m.Text("BSD Name") == "" || size == 0 || !ok || up.Path != Up(m.Path) {
			t.Errorf("%s: name %q, size %d, below %s", m.Path, m.Text("BSD Name"), size, up.Path)
		}
	}
}

func TestHostSystem(t *testing.T) {
	h := open(t)
	root := false
	for _, m := range h.Mounts() {
		if m.Point == "/" {
			root = m.Size > 0 && m.Free < m.Size && strings.HasPrefix(m.Device, "disk") && m.Type != ""
		}
	}
	if !root {
		t.Errorf("no root file system in %+v", h.Mounts())
	}
	if h.Text("machdep.cpu.brand_string") == "" || h.Number("hw.physicalcpu") == 0 || h.Number("hw.memsize") < 1<<30 {
		t.Error("sysctl does not answer")
	}
	if h.Text("no.such.name") != "" || h.Number("no.such.name") != 0 {
		t.Error("sysctl made something up")
	}
	for device, name := range h.NetworkNames() {
		if device == "" || name == "" {
			t.Errorf("interface %q is called %q", device, name)
		}
	}
	for _, a := range h.AudioDevices() {
		if a.UID == "" || (a.Transport != "" && len(a.Transport) != 4) {
			t.Errorf("sound device %+v", a)
		}
	}
}

// Everything macOS hands out has to be given back
func TestHostReleases(t *testing.T) {
	h := open(t)
	var statistics func(uintptr, unsafe.Pointer)
	purego.RegisterLibFunc(&statistics, purego.RTLD_DEFAULT, "malloc_zone_statistics")
	used := func() int {
		var s struct {
			blocks                 uint32
			inUse, most, allocated uintptr
		}
		statistics(0, unsafe.Pointer(&s))
		return int(s.inUse)
	}
	all := func(times int) {
		for range times {
			for _, e := range h.Services("IOMedia", "BSD Name", "Size", "Role", "FullName") {
				h.Parent(e, "Device Characteristics")
			}
			h.At("IODeviceTree:/", "model", "compatible")
			h.NetworkNames()
			h.AudioDevices()
		}
	}
	all(20)
	before := used()
	const times = 100
	all(times)
	//A single string left behind by each of the calls would be far more
	if grown := (used() - before) / times; grown > 2048 {
		t.Errorf("%d bytes stay behind every time", grown)
	}
}

func TestHostParallel(t *testing.T) {
	h := open(t)
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if len(h.Services("IOPlatformExpertDevice", "model", "manufacturer")) != 1 {
				t.Error("the platform is gone")
			}
			h.NetworkNames()
			h.AudioDevices()
		})
	}
	wg.Wait()
}
