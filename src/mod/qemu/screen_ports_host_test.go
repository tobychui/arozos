package qemu

import (
	"bytes"
	"image/png"
	"net"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func ppm(w, h int, comment bool) []byte {
	var b bytes.Buffer
	b.WriteString("P6\n")
	if comment {
		b.WriteString("# made by QEMU\n")
	}
	b.WriteString(strconv.Itoa(w) + " " + strconv.Itoa(h) + "\n255\n")
	for i := 0; i < w*h; i++ {
		b.Write([]byte{200, 100, 50})
	}
	return b.Bytes()
}

func TestDecodePPM(t *testing.T) {
	img, err := decodePPM(bytes.NewReader(ppm(4, 3, true)))
	if err != nil {
		t.Fatal(err)
	}
	if img.Bounds().Dx() != 4 || img.Bounds().Dy() != 3 {
		t.Fatalf("size %v", img.Bounds())
	}
	r, g, b, a := img.At(3, 2).RGBA()
	if r>>8 != 200 || g>>8 != 100 || b>>8 != 50 || a>>8 != 255 {
		t.Errorf("pixel = %d %d %d %d", r>>8, g>>8, b>>8, a>>8)
	}
	bad := [][]byte{[]byte("P3\n1 1\n255\n0 0 0"), []byte("P6\n2 2\n255\nab"), []byte("P6\n1 1\n65535\n"), []byte("P6\n99999 1\n255\n")}
	for _, d := range bad {
		if _, err := decodePPM(bytes.NewReader(d)); err == nil {
			t.Errorf("decodePPM(%q) should fail", d)
		}
	}
}

func TestEncodePreview(t *testing.T) {
	for name, data := range map[string][]byte{"png": testPNG(800, 600), "ppm": ppm(800, 600, false)} {
		out, err := encodePreview(data, 320)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		img, err := png.Decode(bytes.NewReader(out))
		if err != nil {
			t.Fatalf("%s: result is not PNG: %v", name, err)
		}
		if img.Bounds().Dx() != 320 || img.Bounds().Dy() != 240 {
			t.Errorf("%s: scaled to %v, want 320x240", name, img.Bounds())
		}
	}
	small, _ := encodePreview(testPNG(100, 50), 320)
	img, _ := png.Decode(bytes.NewReader(small))
	if img.Bounds().Dx() != 100 {
		t.Errorf("small screens are not enlarged")
	}
	if _, err := encodePreview([]byte("nonsense"), 100); err == nil {
		t.Errorf("garbage must fail")
	}
}

func TestCheckForwards(t *testing.T) {
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	busyPort := busy.Addr().(*net.TCPAddr).Port
	free, _ := net.Listen("tcp", "127.0.0.1:0")
	freePort := free.Addr().(*net.TCPAddr).Port
	free.Close()

	f := func(port int) []PortForward {
		return []PortForward{{Proto: "tcp", Bind: BindLocal, HostPort: port, GuestPort: 22}}
	}
	tests := []struct {
		name   string
		fwds   []PortForward
		taken  map[portUser]string
		errHas string
	}{
		{"free port", f(freePort), nil, ""},
		{"arozos port", f(8080), nil, "ArozOS itself"},
		{"other vm", f(freePort), map[portUser]string{{"tcp", freePort}: "Ubuntu"}, "Ubuntu"},
		{"other vm on udp only", f(freePort), map[portUser]string{{"udp", freePort}: "Ubuntu"}, ""},
		{"listening program", f(busyPort), nil, "in use"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := checkForwards(tt.fwds, []int{8080}, tt.taken)
			if tt.errHas == "" && err != nil {
				t.Fatalf("unexpected %v", err)
			}
			if tt.errHas != "" && (err == nil || !strings.Contains(err.Error(), tt.errHas)) {
				t.Fatalf("want error with %q, got %v", tt.errHas, err)
			}
		})
	}
}

func TestHostProblems(t *testing.T) {
	ready := func() HostInfo {
		h := newFakePlatform(t).host
		return h
	}
	codes := func(h HostInfo) map[string]string {
		h.finish()
		m := map[string]string{}
		for _, p := range h.Problems {
			m[p.Code] = p.Level
		}
		return m
	}
	h := ready()
	if c := codes(h); len(c) != 0 {
		t.Errorf("a ready host has problems: %v", c)
	}
	h.finish()
	if !h.Ready || !h.UEFI || !h.SecureBoot {
		t.Errorf("ready host flags: ready=%v uefi=%v sb=%v", h.Ready, h.UEFI, h.SecureBoot)
	}

	tests := []struct {
		name   string
		break_ func(h *HostInfo)
		code   string
		level  string
	}{
		{"unsupported", func(h *HostInfo) { h.Supported = false }, "unsupported", "error"},
		{"no qemu", func(h *HostInfo) { h.QemuPath = "" }, "qemu-missing", "error"},
		{"old qemu", func(h *HostInfo) { h.QemuVersion = "5.2.0" }, "qemu-old", "error"},
		{"no qemu-img", func(h *HostInfo) { h.QemuImgPath = "" }, "qemu-img-missing", "error"},
		{"missing device", func(h *HostInfo) { delete(h.Devices, "usb-tablet") }, "devices-missing", "error"},
		{"no kvm device", func(h *HostInfo) { h.KVM, h.KVMDevice = false, false }, "kvm-missing", "warning"},
		{"kvm denied", func(h *HostInfo) { h.KVM = false }, "kvm-denied", "warning"},
		{"kvm not built", func(h *HostInfo) { h.KVM, h.Accelerators = false, []string{"tcg"} }, "kvm-not-built", "warning"},
		{"no firmware", func(h *HostInfo) { h.Firmware = nil }, "no-uefi", "warning"},
		{"no secure boot", func(h *HostInfo) { h.Firmware = h.Firmware[1:] }, "no-secure-boot", "warning"},
		{"no swtpm", func(h *HostInfo) { h.SwtpmPath = "" }, "no-swtpm", "warning"},
		{"root without vm user", func(h *HostInfo) { h.Root, h.RunAs = true, "" }, "runs-as-root", "warning"},
		{"no seccomp", func(h *HostInfo) { h.Sandbox = false }, "no-sandbox", "warning"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := ready()
			tt.break_(&h)
			if got := codes(h)[tt.code]; got != tt.level {
				t.Errorf("problem %s = %q, want %q", tt.code, got, tt.level)
			}
			h.finish()
			if h.Ready != (tt.level != "error") {
				t.Errorf("Ready = %v with a %s", h.Ready, tt.level)
			}
		})
	}
}

func TestSameOrigin(t *testing.T) {
	tests := []struct {
		host, origin string
		want         bool
	}{
		{"nas.local:8080", "", true},
		{"nas.local:8080", "http://nas.local:8080", true},
		{"NAS.local:8080", "https://nas.LOCAL:8080", true},
		{"nas.local:8080", "http://evil.example", false},
		{"nas.local:8080", "http://nas.local:9999", false},
		{"nas.local:8080", "::bad", false},
	}
	for _, tt := range tests {
		r := httptest.NewRequest("GET", "http://"+tt.host+"/system/vm/console/vnc", nil)
		r.Host = tt.host
		if tt.origin != "" {
			r.Header.Set("Origin", tt.origin)
		}
		if got := sameOrigin(r); got != tt.want {
			t.Errorf("sameOrigin(host %s, origin %q) = %v", tt.host, tt.origin, got)
		}
	}
}
