package smart

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// States of a disk's health.
const (
	HealthOK      = "ok"
	HealthWarning = "warning" // signs of wear that often come before a failure
	HealthFailing = "failing" // the disk says it is failing
)

// Health is what SMART says about the disk that holds a folder.
type Health struct {
	Device  string    `json:"device"`
	Model   string    `json:"model"`
	Serial  string    `json:"serial,omitempty"`
	Status  string    `json:"status"`
	Detail  string    `json:"detail,omitempty"` // what is wrong, in English
	Checked time.Time `json:"checked"`
}

// Errors of HealthOf.
var (
	// ErrNoDisk: no local disk this program can ask holds the folder, such
	// as a network or memory file system.
	ErrNoDisk = errors.New("no local disk that SMART can ask holds this folder")
	// ErrNoAnswer: smartctl could not read the disk, which usually needs
	// administrator rights.
	ErrNoAnswer = errors.New("the disk did not answer SMART")
)

// healthTTL is how long an answer is kept, so many folders on one disk ask
// it once.
const healthTTL = time.Hour

var (
	healthMu    sync.Mutex
	healthCache = map[string]Health{}
	binOnce     sync.Once
	binPath     string
	binErr      error
)

// smartctl returns the smartctl to run, found once.
func smartctl() (string, error) {
	binOnce.Do(func() { binPath, binErr = findSmartctl() })
	return binPath, binErr
}

// HealthOf asks the disk that holds path how it is doing. Answers are kept
// for an hour per disk. A folder spread over several disks (RAID, LVM)
// gets the worst answer of them.
func HealthOf(path string) (Health, error) {
	devices, err := devicesOf(path)
	if err != nil {
		return Health{}, err
	}
	var worst *Health
	for _, dev := range devices {
		h, err := healthOfDevice(dev)
		if err != nil {
			continue
		}
		if worst == nil || rank(h.Status) > rank(worst.Status) {
			worst = &h
		}
	}
	if worst == nil {
		return Health{}, ErrNoAnswer
	}
	return *worst, nil
}

func rank(status string) int {
	switch status {
	case HealthFailing:
		return 2
	case HealthWarning:
		return 1
	}
	return 0
}

func healthOfDevice(dev string) (Health, error) {
	healthMu.Lock()
	h, ok := healthCache[dev]
	healthMu.Unlock()
	if ok && time.Since(h.Checked) < healthTTL {
		return h, nil
	}
	bin, err := smartctl()
	if err != nil {
		return Health{}, err
	}
	out, err := runSmartctl(bin, dev)
	if err != nil && len(out) == 0 {
		return Health{}, err
	}
	h, err = parseHealth(out)
	if err != nil {
		return Health{}, err
	}
	h.Device, h.Checked = dev, time.Now()
	healthMu.Lock()
	healthCache[dev] = h
	healthMu.Unlock()
	return h, nil
}

// smartReport is the part of "smartctl -H -A -i -j" output HealthOf reads.
type smartReport struct {
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
	SmartStatus  *struct {
		Passed bool `json:"passed"`
	} `json:"smart_status"`
	AtaSmartAttributes struct {
		Table []struct {
			ID         int    `json:"id"`
			Name       string `json:"name"`
			WhenFailed string `json:"when_failed"`
			Raw        struct {
				Value int64 `json:"value"`
			} `json:"raw"`
		} `json:"table"`
	} `json:"ata_smart_attributes"`
	Nvme *struct {
		CriticalWarning int   `json:"critical_warning"`
		MediaErrors     int64 `json:"media_errors"`
		PercentageUsed  int   `json:"percentage_used"`
		AvailableSpare  int   `json:"available_spare"`
		SpareThreshold  int   `json:"available_spare_threshold"`
	} `json:"nvme_smart_health_information_log"`
}

// ATA attributes whose raw count above zero is a sign of a failing disk.
var wearAttributes = map[int]string{
	5:   "%d reallocated sectors",
	187: "%d errors the disk could not correct",
	197: "%d sectors waiting to be reallocated",
	198: "%d sectors that cannot be read",
}

// parseHealth reads smartctl's JSON output.
func parseHealth(out []byte) (Health, error) {
	var r smartReport
	if err := json.Unmarshal(out, &r); err != nil {
		return Health{}, fmt.Errorf("%w: %v", ErrNoAnswer, err)
	}
	if r.SmartStatus == nil {
		return Health{}, ErrNoAnswer
	}
	h := Health{Model: strings.TrimSpace(r.ModelName), Serial: strings.TrimSpace(r.SerialNumber), Status: HealthOK}
	var failing, warning []string
	if !r.SmartStatus.Passed {
		failing = append(failing, "SMART says the disk is failing")
	}
	for _, a := range r.AtaSmartAttributes.Table {
		switch {
		case a.WhenFailed == "FAILING_NOW":
			failing = append(failing, strings.ReplaceAll(a.Name, "_", " ")+" is failing")
		case a.WhenFailed == "In_the_past":
			warning = append(warning, strings.ReplaceAll(a.Name, "_", " ")+" failed in the past")
		}
		if f, ok := wearAttributes[a.ID]; ok && a.Raw.Value > 0 {
			warning = append(warning, fmt.Sprintf(f, a.Raw.Value))
		}
	}
	if n := r.Nvme; n != nil {
		// Bit 2: reliability degraded, bit 3: read only.
		if n.CriticalWarning&0x0c != 0 {
			failing = append(failing, "the disk reports that it is no longer reliable")
		} else if n.CriticalWarning != 0 {
			warning = append(warning, fmt.Sprintf("critical warning %#x", n.CriticalWarning))
		}
		if n.MediaErrors > 0 {
			warning = append(warning, fmt.Sprintf("%d media errors", n.MediaErrors))
		}
		if n.PercentageUsed >= 100 {
			warning = append(warning, fmt.Sprintf("worn out (%d%% used)", n.PercentageUsed))
		}
		if n.SpareThreshold > 0 && n.AvailableSpare < n.SpareThreshold {
			warning = append(warning, fmt.Sprintf("%d%% spare left", n.AvailableSpare))
		}
	}
	switch {
	case len(failing) > 0:
		h.Status, h.Detail = HealthFailing, strings.Join(append(failing, warning...), ", ")
	case len(warning) > 0:
		h.Status, h.Detail = HealthWarning, strings.Join(warning, ", ")
	}
	return h, nil
}
