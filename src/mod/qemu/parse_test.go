package qemu

import (
	"reflect"
	"testing"
)

func TestParseVersion(t *testing.T) {
	tests := map[string]string{
		"QEMU emulator version 7.2.22 (Debian 1:7.2+dfsg-7+deb12u18+b3)\nCopyright": "7.2.22",
		"qemu-img version 9.1.0\n":                                      "9.1.0",
		"TPM emulator version 0.7.1, Copyright (c) 2014-2021 IBM Corp.": "0.7.1",
		"QEMU emulator version 8.2":                                     "8.2",
		"garbage":                                                       "",
	}
	for in, want := range tests {
		if got := parseVersion(in); got != want {
			t.Errorf("parseVersion(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestVersionAtLeast(t *testing.T) {
	tests := []struct {
		v, min string
		want   bool
	}{
		{"7.2.22", "6.2", true}, {"6.2", "6.2", true}, {"6.1.9", "6.2", false},
		{"10.0.0", "9.1", true}, {"9.0.2", "9.1", false}, {"7.10", "7.9", true}, {"", "6.2", false},
	}
	for _, tt := range tests {
		if got := versionAtLeast(tt.v, tt.min); got != tt.want {
			t.Errorf("versionAtLeast(%q, %q) = %v", tt.v, tt.min, got)
		}
	}
}

func TestParseHelpOutputs(t *testing.T) {
	if got := parseAccelHelp("Accelerators supported in QEMU binary:\ntcg\nkvm\n"); !reflect.DeepEqual(got, []string{"tcg", "kvm"}) {
		t.Errorf("parseAccelHelp = %v", got)
	}
	devs := parseDeviceHelp("Controller/Bridge/Hub devices:\nname \"qemu-xhci\", bus PCI\nname \"usb-tablet\", bus usb-bus\n")
	if !devs["qemu-xhci"] || !devs["usb-tablet"] || devs["VGA"] {
		t.Errorf("parseDeviceHelp = %v", devs)
	}
	machines := "Supported machines are:\npc                   Standard PC (i440FX + PIIX, 1996) (alias of pc-i440fx-7.2)\n" +
		"q35                  Standard PC (Q35 + ICH9, 2009) (alias of pc-q35-7.2)\npc-q35-7.2           Standard PC (Q35 + ICH9, 2009)\n" +
		"virt                 QEMU 7.2 ARM Virtual Machine (alias of virt-7.2)\n"
	for alias, want := range map[string]string{"q35": "pc-q35-7.2", "virt": "virt-7.2", "pc-q35-7.2": "pc-q35-7.2", "nope": ""} {
		if got := parseMachineAlias(machines, alias); got != want {
			t.Errorf("parseMachineAlias(%s) = %q, want %q", alias, got, want)
		}
	}
	if got := parseLines("prefix/share/qemu\n\nprefix/share/seabios\n"); len(got) != 2 {
		t.Errorf("parseLines = %v", got)
	}
}

func TestParseProc(t *testing.T) {
	stat := "4242 (qemu-system-x86) S 1 4242 4242 0 -1 4194560 1234 0 0 0 150 75 0 0 20 0 9 0 12345 0 0"
	if got, err := parseProcStatTicks(stat); err != nil || got != 225 {
		t.Errorf("parseProcStatTicks = %d, %v; want 225", got, err)
	}
	weird := "77 (a) b (c)) R 1 1 1 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 1 0 0"
	if got, err := parseProcStatTicks(weird); err != nil || got != 15 {
		t.Errorf("a command name with brackets: %d, %v", got, err)
	}
	if _, err := parseProcStatTicks("bad"); err == nil {
		t.Errorf("malformed stat should fail")
	}
	status := "Name:\tqemu\nVmPeak:\t 999 kB\nVmRSS:\t  524288 kB\n"
	if got, err := parseKBField(status, "VmRSS"); err != nil || got != 524288*1024 {
		t.Errorf("parseKBField = %d, %v", got, err)
	}
	if _, err := parseKBField(status, "VmSwap"); err == nil {
		t.Errorf("missing field should fail")
	}
}

func TestUnitFromCgroup(t *testing.T) {
	tests := map[string]string{
		"0::/system.slice/arozos.service\n":                                                    "arozos.service",
		"0::/user.slice/user-1000.slice/session-188.scope\n":                                   "",
		"12:pids:/system.slice/x.service\n1:name=systemd:/system.slice/arozos.service\n0::/\n": "arozos.service",
		"0::/system.slice/docker-abc.scope\n":                                                  "",
		"":                                                                                     "",
	}
	for in, want := range tests {
		if got := unitFromCgroup(in); got != want {
			t.Errorf("unitFromCgroup(%q) = %q, want %q", in, got, want)
		}
	}
}
