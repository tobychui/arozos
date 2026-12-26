package procinfo

import (
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"

	"imuslab.com/arozos/mod/info/sysfs"
)

// clockTicks is USER_HZ, the unit of the times in /proc; it is 100 on every
// architecture ArozOS is built for
const clockTicks = 100

// procReader reads processes from a /proc tree, two small files each
type procReader struct {
	tree     sysfs.Tree
	pageSize uint64
	userName func(uid string) string
}

func newProcReader(tree sysfs.Tree) *procReader {
	return &procReader{tree: tree, pageSize: uint64(os.Getpagesize()), userName: func(uid string) string {
		if u, err := user.LookupId(uid); err == nil {
			return u.Username
		}
		return uid
	}}
}

func (p *procReader) read(needStatic func(procKey) bool) ([]procRecord, error) {
	booted := bootTime(string(p.tree.Bytes("proc/stat")))
	if booted == 0 {
		return nil, errors.New("cannot read the process information of the kernel")
	}
	var out []procRecord
	for _, name := range p.tree.List("proc") {
		pid, err := strconv.ParseInt(name, 10, 32)
		if err != nil || pid <= 0 {
			continue
		}
		dir := "proc/" + name
		st, ok := parseStat(string(p.tree.Bytes(dir + "/stat")))
		if !ok {
			continue //ended meanwhile
		}
		r := procRecord{
			key:       procKey{pid: int32(pid), created: booted*1000 + int64(st.started*1000/clockTicks)},
			cpuTime:   float64(st.ticks) / clockTicks,
			rss:       st.rssPages * p.pageSize,
			vms:       st.vsize,
			threads:   st.threads,
			state:     st.state,
			suspended: st.state == "T",
		}
		r.private = privateMemory(string(p.tree.Bytes(dir+"/statm")), p.pageSize)
		if needStatic(r.key) {
			s := procStatic{ppid: st.ppid, name: st.name}
			args := strings.Split(strings.TrimRight(string(p.tree.Bytes(dir+"/cmdline")), "\x00"), "\x00")
			s.command = shorten(strings.Join(args, " "))
			s.name = fullName(st.name, args[0])
			if uid := statusField(string(p.tree.Bytes(dir+"/status")), "Uid"); uid != "" {
				s.user = p.userName(uid)
			}
			r.static = &s
		}
		out = append(out, r)
	}
	if len(out) == 0 {
		return nil, errors.New("the kernel lists no processes")
	}
	return out, nil
}

// procStat is what is used of /proc/<pid>/stat
type procStat struct {
	name     string
	state    string
	ppid     int32
	ticks    uint64 //user and system time
	threads  int32
	started  uint64 //ticks after boot
	vsize    uint64
	rssPages uint64
}

// parseStat reads /proc/<pid>/stat. The name is in brackets and may hold
// spaces and brackets itself, so the fields are counted from the last one.
func parseStat(line string) (procStat, bool) {
	open, end := strings.IndexByte(line, '('), strings.LastIndexByte(line, ')')
	if open < 0 || end < open {
		return procStat{}, false
	}
	f := strings.Fields(line[end+1:]) //f[0] is field 3, the state
	if len(f) < 22 {
		return procStat{}, false
	}
	num := func(field int) uint64 {
		v, _ := strconv.ParseUint(f[field-3], 10, 64)
		return v
	}
	st := procStat{
		name: line[open+1 : end], ppid: int32(num(4)), ticks: num(14) + num(15), threads: int32(num(20)),
		started: num(22), vsize: num(23), rssPages: num(24),
	}
	switch f[0] {
	case "R", "S", "D", "Z", "I":
		st.state = f[0]
	case "T", "t":
		st.state = "T"
	}
	return st, true
}

// privateMemory is the resident memory of /proc/<pid>/statm that is not
// shared with other processes
func privateMemory(statm string, pageSize uint64) uint64 {
	f := strings.Fields(statm)
	if len(f) < 3 {
		return 0
	}
	resident, _ := strconv.ParseUint(f[1], 10, 64)
	shared, _ := strconv.ParseUint(f[2], 10, 64)
	if shared > resident {
		return 0
	}
	return (resident - shared) * pageSize
}

// fullName completes the name of a process, which the kernel cuts after 15
// bytes, from the program it was started as
func fullName(name, program string) string {
	if len(name) < 15 {
		return name
	}
	if full := filepath.Base(filepath.ToSlash(program)); strings.HasPrefix(full, name) {
		return full
	}
	return name
}

// statusField is the first value of a line in /proc/<pid>/status
func statusField(status, key string) string {
	for _, line := range strings.Split(status, "\n") {
		if rest, ok := strings.CutPrefix(line, key+":"); ok {
			if f := strings.Fields(rest); len(f) > 0 {
				return f[0]
			}
		}
	}
	return ""
}

// bootTime is the start of the system in unix seconds, from /proc/stat
func bootTime(stat string) int64 {
	for _, line := range strings.Split(stat, "\n") {
		if rest, ok := strings.CutPrefix(line, "btime "); ok {
			v, _ := strconv.ParseInt(strings.TrimSpace(rest), 10, 64)
			return v
		}
	}
	return 0
}
