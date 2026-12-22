package qemu

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// descriptor returns a firmware descriptor JSON whose images live in dir.
func descriptor(dir, name, arch, machines string, features ...string) string {
	code := filepath.Join(dir, name+"_CODE.fd")
	vars := filepath.Join(dir, name+"_VARS.fd")
	os.WriteFile(code, []byte("c"), 0644)
	os.WriteFile(vars, []byte("v"), 0644)
	f := `"` + strings.Join(features, `","`) + `"`
	if len(features) == 0 {
		f = ""
	}
	return `{"description":"` + name + `","interface-types":["uefi"],
		"mapping":{"device":"flash","executable":{"filename":"` + code + `","format":"raw"},
		"nvram-template":{"filename":"` + vars + `","format":"raw"}},
		"targets":[{"architecture":"` + arch + `","machines":["` + machines + `"]}],
		"features":[` + f + `],"tags":[]}`
}

func TestParseFirmwareDescriptor(t *testing.T) {
	dir := t.TempDir()
	fw, err := ParseFirmwareDescriptor([]byte(descriptor(dir, "ms", ArchX86, "pc-q35-*", "secure-boot", "enrolled-keys", "requires-smm")), "40.json")
	if err != nil {
		t.Fatal(err)
	}
	if !fw.Has("secure-boot") || !fw.Has("requires-smm") || fw.Has("amd-sev") {
		t.Errorf("features parsed wrong: %v", fw.Features)
	}
	if !fw.Fits(ArchX86, "pc-q35-7.2") || fw.Fits(ArchX86, "pc-i440fx-7.2") || fw.Fits(ArchARM64, "pc-q35-7.2") {
		t.Errorf("machine matching wrong")
	}
	bad := []string{
		`{"mapping":{"device":"memory","filename":"/x"}}`,
		`{"mapping":{"device":"flash","mode":"stateless","executable":{"filename":"/x"}}}`,
		`{"mapping":{"device":"flash","executable":{"filename":"/x","format":"qcow2"},"nvram-template":{"filename":"/y","format":"raw"}}}`,
		`{"mapping":{"device":"flash","executable":{"filename":"/x"}}}`,
		`not json`,
	}
	for _, b := range bad {
		if _, err := ParseFirmwareDescriptor([]byte(b), "x.json"); err == nil {
			t.Errorf("descriptor %s should be refused", b)
		}
	}
}

func TestLoadFirmwarePriority(t *testing.T) {
	img := t.TempDir()
	etc, share := t.TempDir(), t.TempDir()
	os.WriteFile(filepath.Join(share, "60-plain.json"), []byte(descriptor(img, "plain", ArchX86, "pc-q35-*")), 0644)
	os.WriteFile(filepath.Join(share, "50-sb.json"), []byte(descriptor(img, "sb", ArchX86, "pc-q35-*", "secure-boot", "enrolled-keys")), 0644)
	// /etc overrides 60-plain with another file and masks 50-sb with an empty one.
	os.WriteFile(filepath.Join(etc, "60-plain.json"), []byte(descriptor(img, "override", ArchX86, "pc-q35-*")), 0644)
	os.WriteFile(filepath.Join(etc, "50-sb.json"), nil, 0644)
	// A descriptor whose images are missing is skipped.
	missing := strings.ReplaceAll(descriptor(img, "gone", ArchX86, "pc-q35-*"), img, filepath.Join(img, "nowhere"))
	os.WriteFile(filepath.Join(share, "70-gone.json"), []byte(missing), 0644)

	list := LoadFirmware([]string{filepath.Join(img, "no-such-dir"), etc, share})
	if len(list) != 1 || list[0].Description != "override" {
		names := []string{}
		for _, f := range list {
			names = append(names, f.Description)
		}
		t.Fatalf("got %v, want only the override", names)
	}
}

func TestSelectFirmware(t *testing.T) {
	dir := t.TempDir()
	parse := func(name string, features ...string) *Firmware {
		f, err := ParseFirmwareDescriptor([]byte(descriptor(dir, name, ArchX86, "pc-q35-*", features...)), name)
		if err != nil {
			t.Fatal(err)
		}
		return f
	}
	sev := parse("sev", "amd-sev-es")
	ms := parse("ms", "secure-boot", "enrolled-keys", "requires-smm")
	sbOff := parse("sb-off", "secure-boot", "requires-smm")
	plain := parse("plain")

	tests := []struct {
		name   string
		list   []*Firmware
		sb     bool
		want   string
		errHas string
	}{
		{"secure boot takes enrolled keys", []*Firmware{sev, plain, sbOff, ms}, true, "ms", ""},
		{"plain preferred without secure boot", []*Firmware{ms, sbOff, plain}, false, "plain", ""},
		{"secure boot off by default as fallback", []*Firmware{ms, sbOff}, false, "sb-off", ""},
		{"no enrolled keys", []*Firmware{plain, sbOff}, true, "", "Secure Boot"},
		{"only confidential computing images", []*Firmware{sev}, false, "", "no UEFI"},
		{"enrolled only is not used without secure boot", []*Firmware{ms}, false, "", "no UEFI"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f, err := SelectFirmware(tt.list, ArchX86, "pc-q35-7.2", tt.sb)
			if tt.errHas != "" {
				if err == nil || !strings.Contains(err.Error(), tt.errHas) {
					t.Fatalf("want error with %q, got %v", tt.errHas, err)
				}
				return
			}
			if err != nil || f.Description != tt.want {
				t.Fatalf("got %v, %v; want %s", f, err, tt.want)
			}
		})
	}
	if _, err := SelectFirmware([]*Firmware{plain}, ArchARM64, "virt-7.2", false); err == nil {
		t.Errorf("x86 firmware must not be picked for ARM64")
	}
}
