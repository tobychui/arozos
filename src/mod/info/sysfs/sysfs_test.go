package sysfs

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestDir(t *testing.T) {
	root := t.TempDir()
	if real, err := filepath.EvalSymlinks(root); err == nil {
		root = real //e.g. /var on macOS
	}
	os.MkdirAll(filepath.Join(root, "sys", "block", "sda"), 0755)
	os.WriteFile(filepath.Join(root, "sys", "block", "sda", "size"), []byte("1000\n"), 0644)
	os.WriteFile(filepath.Join(root, "sys", "block", "sda", "big"), []byte(strings.Repeat("x", 10000)), 0644)
	d := Dir(root)
	if got := Text(d, "sys/block/sda/size"); got != "1000" {
		t.Errorf("Text = %q", got)
	}
	if got := len(d.Bytes("sys/block/sda/big")); got != 10000 {
		t.Errorf("read %d bytes", got)
	}
	if got := d.List("sys/block/sda"); !reflect.DeepEqual(got, []string{"big", "size"}) {
		t.Errorf("List = %v", got)
	}
	if got := d.Real("sys/block/../block/sda"); got != "sys/block/sda" {
		t.Errorf("Real = %q", got)
	}
	if d.Bytes("nothing") != nil || d.List("nothing") != nil || Exists(d, "nothing") {
		t.Error("found something that is not there")
	}
}

func TestMap(t *testing.T) {
	m := Map{
		"sys/devices/pci0/0000:01/net/eth0/address": "aa:bb\n",
		"sys/devices/pci0/0000:01/vendor":           "0x8086\n",
		"sys/devices/pci0/0000:01/net/eth0/device":  "-> ../../../0000:01",
		"sys/class/net/eth0":                        "-> ../../devices/pci0/0000:01/net/eth0",
		"sys/class/net/loop":                        "-> loop",
		"sys/abs":                                   "-> /sys/devices",
	}
	if got := Text(m, "sys/class/net/eth0/address"); got != "aa:bb" {
		t.Errorf("Text = %q", got)
	}
	if got := m.Real("sys/class/net/eth0/device"); got != "sys/devices/pci0/0000:01" {
		t.Errorf("Real = %q", got)
	}
	if got, ok := Uint(m, "sys/class/net/eth0/device/vendor"); !ok || got != 0x8086 {
		t.Errorf("Uint = %#x, %v", got, ok)
	}
	if got := m.List("sys/class/net"); !reflect.DeepEqual(got, []string{"eth0", "loop"}) {
		t.Errorf("List = %v", got)
	}
	if got := m.List("sys/abs/pci0/0000:01"); !reflect.DeepEqual(got, []string{"net", "vendor"}) {
		t.Errorf("List through a link = %v", got)
	}
	for _, missing := range []string{"sys/class/net/loop", "sys/class/net/eth1", "sys/devices/pci0/0000:01/vendor/x"} {
		if Exists(m, missing) || m.Bytes(missing) != nil {
			t.Errorf("%s exists", missing)
		}
	}
	if _, ok := Uint(m, "sys/class/net/eth0/address"); ok {
		t.Error("text read as a number")
	}
}
