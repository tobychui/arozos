//go:build !windows && !linux

package procinfo

import "github.com/shirou/gopsutil/v4/process"

// readProcesses reads every process through gopsutil. A process that ends
// or refuses a question still appears with what could be read. The state is
// left out: gopsutil runs ps for it here.
func readProcesses(needStatic func(procKey) bool) ([]procRecord, error) {
	pids, err := process.Pids()
	if err != nil {
		return nil, err
	}
	out := make([]procRecord, 0, len(pids))
	for _, pid := range pids {
		p := &process.Process{Pid: pid}
		created, err := p.CreateTime()
		if err != nil {
			created = 0
		}
		r := procRecord{key: procKey{pid: pid, created: created}}
		if needStatic(r.key) {
			st := procStatic{}
			st.ppid, _ = p.Ppid()
			st.name, _ = p.Name()
			st.user, _ = p.Username()
			st.command, _ = p.Cmdline()
			st.command = shorten(st.command)
			r.static = &st
		}
		if t, err := p.Times(); err == nil && t != nil {
			r.cpuTime = t.User + t.System
		}
		if m, err := p.MemoryInfo(); err == nil && m != nil {
			r.rss, r.vms = m.RSS, m.VMS
		}
		r.threads, _ = p.NumThreads()
		out = append(out, r)
	}
	return out, nil
}
