package qemu

/*
	media.go

	Discs in the CD drives. A disc is an ArozOS virtual path, resolved with
	the permissions of the user who inserted it, or a driver disc kept in
	<BaseDir>/drivers (vmdrivers:/<name>.iso, for example the Windows VirtIO
	drivers that install-qemu.sh --virtio-win downloads).

	While a VM runs, ArozOS opens the file itself and hands the descriptor to
	QEMU (QMP add-fd), then points the drive at /dev/fdset/N. That works
	although QEMU then runs as an account that cannot read users' folders.
*/

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// DriversPrefix marks a driver disc from <BaseDir>/drivers.
const DriversPrefix = "vmdrivers:/"

func (m *Manager) driversDir() string { return filepath.Join(m.base, "drivers") }

// driverDiscs lists the ISO files in the drivers folder.
func (m *Manager) driverDiscs() []string {
	out := []string{}
	entries, err := os.ReadDir(m.driversDir())
	if err != nil {
		return out
	}
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".iso") && driverName(e.Name()) {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

func driverName(name string) bool {
	return tokenPattern.MatchString(name) && strings.HasSuffix(strings.ToLower(name), ".iso")
}

// resolveMedia turns a disc reference into a local file.
func (m *Manager) resolveMedia(owner, vpath string) (string, error) {
	if strings.HasPrefix(vpath, DriversPrefix) {
		name := strings.TrimPrefix(vpath, DriversPrefix)
		if !driverName(name) {
			return "", errors.New("invalid driver disc name")
		}
		p := filepath.Join(m.driversDir(), name)
		if !fileExists(p) {
			return "", errors.New("the driver disc " + name + " is not in " + m.driversDir())
		}
		return p, nil
	}
	return m.resolveFile(owner, vpath)
}

// mediaOwner is the user a disc is resolved with: nobody for driver discs.
func mediaOwner(vpath, actor string) string {
	if vpath == "" || strings.HasPrefix(vpath, DriversPrefix) {
		return ""
	}
	return actor
}

// SetMedia puts a disc into CD drive number drive, or empties it (vpath "").
// A running VM gets the change at once.
func (m *Manager) SetMedia(id string, drive int, vpath, actor string) error {
	e, err := m.entry(id)
	if err != nil {
		return err
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()
	if err := m.noJob(e); err != nil {
		return err
	}
	e.mu.Lock()
	cfg, dir, c, active, starting := e.cfg.Clone(), e.dir, e.qmp, e.active(), e.state == StateStarting
	e.mu.Unlock()
	if starting {
		return errors.New("the VM is starting; change the disc in a moment")
	}
	if drive < 0 || drive >= len(cfg.CDROMs) {
		return errors.New("no such CD drive")
	}
	path := ""
	if vpath != "" {
		if path, err = m.resolveMedia(mediaOwner(vpath, actor), vpath); err != nil {
			return errors.New("the disc cannot be used: " + err.Error())
		}
	}
	if active && c != nil {
		if err := liveMedia(c, drive, path); err != nil {
			return err
		}
	}
	cfg.CDROMs[drive].VPath, cfg.CDROMs[drive].Owner = vpath, mediaOwner(vpath, actor)
	if err := cfg.Validate(Limits{}); err != nil {
		return err
	}
	if err := saveConfig(dir, cfg); err != nil {
		return err
	}
	e.mu.Lock()
	e.cfg = cfg
	e.mu.Unlock()
	return nil
}

// liveMedia changes the disc of drive cd<drive> in a running VM ("" ejects).
func liveMedia(c *QMPClient, drive int, path string) error {
	dev := "cd" + strconv.Itoa(drive)
	if path == "" {
		_, err := c.Execute("eject", map[string]interface{}{"id": dev, "force": true}, 5*time.Second)
		if err != nil && !strings.Contains(err.Error(), "No medium") && !strings.Contains(err.Error(), "not inserted") {
			return fmt.Errorf("QEMU could not eject the disc: %v", err)
		}
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	ret, err := c.ExecuteWithFile("add-fd", map[string]string{"opaque": dev}, f, 5*time.Second)
	if err != nil {
		return fmt.Errorf("QEMU did not take the disc: %v", err)
	}
	var set struct {
		ID int `json:"fdset-id"`
	}
	if err := json.Unmarshal(ret, &set); err != nil {
		return err
	}
	args := map[string]interface{}{"id": dev, "filename": "/dev/fdset/" + strconv.Itoa(set.ID),
		"format": "raw", "read-only-mode": "read-only", "force": true}
	_, err = c.Execute("blockdev-change-medium", args, 10*time.Second)
	if err != nil && strings.Contains(err.Error(), "force") {
		// Older QEMU without the force argument.
		delete(args, "force")
		_, err = c.Execute("blockdev-change-medium", args, 10*time.Second)
	}
	// QEMU closes the descriptor itself once the disc leaves the drive.
	c.Execute("remove-fd", map[string]int{"fdset-id": set.ID}, 5*time.Second)
	if err != nil {
		return fmt.Errorf("QEMU could not change the disc: %v", err)
	}
	return nil
}
