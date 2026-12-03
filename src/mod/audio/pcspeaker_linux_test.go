//go:build linux

package audio

import "testing"

func TestHasPCSpeaker(t *testing.T) {
	cases := []struct {
		name    string
		devices string
		want    bool
	}{
		{"pcspkr loaded", "I: Bus=0010 Vendor=001f Product=0001 Version=0100\nN: Name=\"PC Speaker\"\nP: Phys=isa0061/input0\nS: Sysfs=/devices/platform/pcspkr/input/input5\n", true},
		{"sysfs path only", "S: Sysfs=/devices/platform/pcspkr/input/input3\n", true},
		{"keyboard only", "N: Name=\"AT Translated Set 2 keyboard\"\n", false},
		{"empty", "", false},
	}
	for _, c := range cases {
		if got := hasPCSpeaker([]byte(c.devices)); got != c.want {
			t.Errorf("%s: hasPCSpeaker = %v, want %v", c.name, got, c.want)
		}
	}
}
