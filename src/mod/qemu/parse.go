package qemu

/*
	parse.go

	Parsers for what QEMU and /proc print, kept apart from the code that runs
	them so they are tested without either.
*/

import (
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
)

var (
	versionPattern = regexp.MustCompile(`version (\d+\.\d+(?:\.\d+)?)`)
	devicePattern  = regexp.MustCompile(`name "([^"]+)"`)
)

// parseVersion returns the first "version X.Y.Z" in QEMU's --version output.
func parseVersion(out string) string {
	m := versionPattern.FindStringSubmatch(out)
	if m == nil {
		return ""
	}
	return m[1]
}

// versionAtLeast compares dotted versions numerically.
func versionAtLeast(v, min string) bool {
	if v == "" {
		return false
	}
	a, b := strings.Split(v, "."), strings.Split(min, ".")
	for i := 0; i < len(b); i++ {
		x, y := 0, 0
		if i < len(a) {
			x, _ = strconv.Atoi(a[i])
		}
		y, _ = strconv.Atoi(b[i])
		if x != y {
			return x > y
		}
	}
	return true
}

// parseAccelHelp lists the accelerators in "-accel help" output.
func parseAccelHelp(out string) []string {
	list := []string{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.Contains(line, " ") || strings.HasSuffix(line, ":") {
			continue
		}
		list = append(list, line)
	}
	return list
}

// parseDeviceHelp returns the device names in "-device help" output.
func parseDeviceHelp(out string) map[string]bool {
	set := map[string]bool{}
	for _, m := range devicePattern.FindAllStringSubmatch(out, -1) {
		set[m[1]] = true
	}
	return set
}

// parseMachineAlias resolves an alias such as q35 to the versioned machine
// it stands for ("q35  Standard PC (...) (alias of pc-q35-7.2)").
func parseMachineAlias(out, alias string) string {
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || fields[0] != alias {
			continue
		}
		if i := strings.Index(line, "(alias of "); i >= 0 {
			rest := line[i+len("(alias of "):]
			if j := strings.Index(rest, ")"); j > 0 {
				return rest[:j]
			}
		}
		return alias
	}
	return ""
}

// parseLines returns the non-empty lines (the -L help data folders).
func parseLines(out string) []string {
	list := []string{}
	for _, line := range strings.Split(out, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			list = append(list, line)
		}
	}
	return list
}

// parseProcStatTicks returns utime + stime from a /proc/<pid>/stat line, in clock ticks.
func parseProcStatTicks(stat string) (uint64, error) {
	// The command name can hold spaces and brackets; fields resume after the last ')'.
	i := strings.LastIndexByte(stat, ')')
	if i < 0 {
		return 0, errors.New("malformed stat")
	}
	f := strings.Fields(stat[i+1:])
	// f[0] is field 3 (state); utime and stime are fields 14 and 15.
	if len(f) < 13 {
		return 0, errors.New("malformed stat")
	}
	u, err1 := strconv.ParseUint(f[11], 10, 64)
	s, err2 := strconv.ParseUint(f[12], 10, 64)
	if err1 != nil || err2 != nil {
		return 0, errors.New("malformed stat")
	}
	return u + s, nil
}

// parseKBField returns a "Name:   123 kB" field of /proc status or meminfo text, in bytes.
func parseKBField(text, name string) (int64, error) {
	for _, line := range strings.Split(text, "\n") {
		if !strings.HasPrefix(line, name+":") {
			continue
		}
		f := strings.Fields(line[len(name)+1:])
		if len(f) == 0 {
			break
		}
		n, err := strconv.ParseInt(f[0], 10, 64)
		if err != nil {
			return 0, err
		}
		return n * 1024, nil
	}
	return 0, errors.New(name + " not found")
}

// unitFromCgroup returns the systemd service named in /proc/self/cgroup text
// ("0::/system.slice/arozos.service"), or "" when the process is in none.
func unitFromCgroup(text string) string {
	unit := ""
	for _, line := range strings.Split(text, "\n") {
		parts := strings.SplitN(line, ":", 3)
		if len(parts) != 3 || (parts[1] != "" && parts[1] != "name=systemd") {
			continue
		}
		for _, p := range strings.Split(parts[2], "/") {
			if strings.HasSuffix(p, ".service") {
				unit = p
			}
		}
		if parts[1] == "" && unit != "" {
			return unit
		}
	}
	return unit
}

// parseImageInfo reads `qemu-img info --output=json`, including every other
// file the image names (backing file, qcow2 data file, VMDK extents).
func parseImageInfo(out []byte) (DiskInfo, error) {
	var info struct {
		Format      string `json:"format"`
		VirtualSize int64  `json:"virtual-size"`
		ActualSize  int64  `json:"actual-size"`
		Backing     string `json:"backing-filename"`
		Snapshots   []struct {
			Name        string `json:"name"`
			VMStateSize int64  `json:"vm-state-size"`
			DateSec     int64  `json:"date-sec"`
		} `json:"snapshots"`
		FullBacking    string `json:"full-backing-filename"`
		FormatSpecific struct {
			Data struct {
				DataFile string `json:"data-file"`
				Extents  []struct {
					Filename string `json:"filename"`
				} `json:"extents"`
			} `json:"data"`
		} `json:"format-specific"`
	}
	if err := json.Unmarshal(out, &info); err != nil {
		return DiskInfo{}, err
	}
	d := DiskInfo{Format: info.Format, VirtualSize: info.VirtualSize, ActualSize: info.ActualSize, References: []string{}, Snapshots: []ImageSnapshot{}}
	for _, s := range info.Snapshots {
		d.Snapshots = append(d.Snapshots, ImageSnapshot{Tag: s.Name, VMStateSize: s.VMStateSize, Date: s.DateSec})
	}
	for _, r := range []string{info.Backing, info.FullBacking, info.FormatSpecific.Data.DataFile} {
		if r != "" {
			d.References = append(d.References, r)
		}
	}
	for _, x := range info.FormatSpecific.Data.Extents {
		if x.Filename != "" {
			d.References = append(d.References, x.Filename)
		}
	}
	return d, nil
}

// parseConvertProgress reads one "    (12.34/100%)" line of qemu-img convert -p.
func parseConvertProgress(line string) (float64, bool) {
	line = strings.TrimSpace(line)
	if !strings.HasPrefix(line, "(") || !strings.HasSuffix(line, "/100%)") {
		return 0, false
	}
	v, err := strconv.ParseFloat(strings.TrimSuffix(strings.TrimPrefix(line, "("), "/100%)"), 64)
	if err != nil || v < 0 || v > 100 {
		return 0, false
	}
	return v, true
}
