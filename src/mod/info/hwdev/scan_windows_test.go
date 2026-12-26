//go:build windows

package hwdev

import "testing"

// Every disk hangs on a controller, every port of a hub has its number
func TestWindowsTree(t *testing.T) {
	list, _, err := New().List()
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]*Device{}
	for _, d := range list {
		byID[d.ID] = d
	}
	for _, d := range list {
		if d.ID == rootNode {
			t.Error("the root of Windows is listed")
		}
		if d.Disk != nil && (d.Parent == RootID || d.Disk.Size == 0) {
			t.Errorf("disk %s hangs on %s, %d bytes", d.Name, d.Parent, d.Disk.Size)
		}
		if d.USB == nil {
			continue
		}
		for i, p := range d.USB.Ports {
			if p.Number != i+1 {
				t.Errorf("%s: port %d has the number %d", d.Name, i+1, p.Number)
			}
			if p.Device != "" && byID[p.Device].Parent != d.ID {
				t.Errorf("%s: port %d leads to %s", d.Name, p.Number, p.Device)
			}
		}
	}
}
