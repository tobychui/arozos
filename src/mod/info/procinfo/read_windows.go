//go:build windows

package procinfo

import (
	"errors"
	"fmt"
	"sync"
	"unsafe"

	"github.com/shirou/gopsutil/v4/process"
	"golang.org/x/sys/windows"
)

// systemThread is SYSTEM_THREAD_INFORMATION; one per thread follows each
// process in the answer of the system
type systemThread struct {
	KernelTime      int64
	UserTime        int64
	CreateTime      int64
	WaitTime        uint32
	StartAddress    uintptr
	UniqueProcess   uintptr
	UniqueThread    uintptr
	Priority        int32
	BasePriority    int32
	ContextSwitches uint32
	ThreadState     uint32
	WaitReason      uint32
	_               uint32 //8 byte alignment, which Go does not add on 386
}

const (
	threadWaiting   = 5 //ThreadState: Waiting
	reasonSuspended = 5 //WaitReason: Suspended
	ticksPerSecond  = 1e7
	ticksTo1970     = 116444736000000000 //100 ns units between 1601 and 1970
)

// systemProcesses asks the system for every process at once
func systemProcesses() ([]uint64, error) {
	size := uint32(512 << 10)
	for try := 0; try < 8; try++ {
		buf := make([]uint64, size/8) //aligned for the structures in it
		var needed uint32
		err := windows.NtQuerySystemInformation(windows.SystemProcessInformation, unsafe.Pointer(&buf[0]), size, &needed)
		if err == nil {
			return buf, nil
		}
		if !errors.Is(err, windows.STATUS_INFO_LENGTH_MISMATCH) && !errors.Is(err, windows.STATUS_BUFFER_TOO_SMALL) {
			return nil, err
		}
		//More processes may start before the next try
		size = max(size*2, needed+64<<10) &^ 7
	}
	return nil, errors.New("the list of processes keeps growing")
}

// readProcesses reads every process with one system call. Only new processes
// are asked for their user, command line and description.
func readProcesses(needStatic func(procKey) bool) ([]procRecord, error) {
	buf, err := systemProcesses()
	if err != nil {
		return nil, err
	}
	base, size := unsafe.Pointer(&buf[0]), uintptr(len(buf)*8)
	var out []procRecord
	for at := uintptr(0); at+unsafe.Sizeof(windows.SYSTEM_PROCESS_INFORMATION{}) <= size; {
		p := (*windows.SYSTEM_PROCESS_INFORMATION)(unsafe.Add(base, at))
		r := procRecord{
			key:     procKey{pid: int32(p.UniqueProcessID)},
			cpuTime: float64(p.UserTime+p.KernelTime) / ticksPerSecond,
			rss:     uint64(p.WorkingSetSize),
			private: uint64(max(p.WorkingSetPrivateSize, 0)),
			vms:     uint64(p.PagefileUsage),
			threads: int32(p.NumberOfThreads),
			handles: p.HandleCount,
		}
		if p.CreateTime > ticksTo1970 {
			r.key.created = (p.CreateTime - ticksTo1970) / 1e4
		}
		if p.UniqueProcessID == 0 {
			r.cpuTime = 0 //the idle process: what it uses is what is free
		}
		r.suspended = allSuspended(base, at+unsafe.Sizeof(*p), size, p.NumberOfThreads)
		if needStatic(r.key) {
			st := processStatic(uint32(p.UniqueProcessID))
			st.ppid, st.name = int32(p.InheritedFromUniqueProcessID), p.ImageName.String()
			switch {
			case p.UniqueProcessID == 0:
				st.name = "System Idle Process"
			case st.name == "":
				st.name = "System"
			}
			r.static = &st
		}
		out = append(out, r)
		if p.NextEntryOffset == 0 {
			break
		}
		at += uintptr(p.NextEntryOffset)
	}
	return out, nil
}

// allSuspended tells if a process does nothing until it is resumed, as
// Windows does with store apps in the background
func allSuspended(base unsafe.Pointer, at, size uintptr, count uint32) bool {
	one := unsafe.Sizeof(systemThread{})
	if count == 0 || at+one*uintptr(count) > size {
		return false
	}
	for i := uintptr(0); i < uintptr(count); i++ {
		t := (*systemThread)(unsafe.Add(base, at+i*one))
		if t.ThreadState != threadWaiting || t.WaitReason != reasonSuspended {
			return false
		}
	}
	return true
}

// processStatic reads the user, command line and description of a process;
// protected processes keep them to themselves
func processStatic(pid uint32) procStatic {
	var st procStatic
	if pid == 0 {
		return st
	}
	p := &process.Process{Pid: int32(pid)}
	st.user, _ = p.Username()
	st.command, _ = p.Cmdline()
	st.command = shorten(st.command)
	st.description = fileDescription(programPath(pid))
	return st
}

// programPath is the file a process runs, "" when unknown
func programPath(pid uint32) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	buf := make([]uint16, windows.MAX_LONG_PATH)
	n := uint32(len(buf))
	if windows.QueryFullProcessImageName(h, 0, &buf[0], &n) != nil {
		return ""
	}
	return windows.UTF16ToString(buf[:n])
}

// descriptions remembers the texts read from program files
var descriptions = struct {
	sync.Mutex
	of map[string]string
}{of: map[string]string{}}

const maxDescriptions = 4000

func fileDescription(path string) string {
	if path == "" {
		return ""
	}
	descriptions.Lock()
	defer descriptions.Unlock()
	if d, ok := descriptions.of[path]; ok {
		return d
	}
	if len(descriptions.of) >= maxDescriptions {
		clear(descriptions.of)
	}
	d := readDescription(path)
	descriptions.of[path] = d
	return d
}

// readDescription returns the FileDescription in the version information of
// a program, in the first language it has
func readDescription(path string) string {
	size, err := windows.GetFileVersionInfoSize(path, nil)
	if err != nil || size == 0 {
		return ""
	}
	buf := make([]byte, size)
	if windows.GetFileVersionInfo(path, 0, size, unsafe.Pointer(&buf[0])) != nil {
		return ""
	}
	var langs *[2]uint16 //language and code page
	var n uint32
	block := unsafe.Pointer(&buf[0])
	if windows.VerQueryValue(block, `\VarFileInfo\Translation`, unsafe.Pointer(&langs), &n) != nil || langs == nil || n < 4 {
		return ""
	}
	var text *uint16
	key := fmt.Sprintf(`\StringFileInfo\%04x%04x\FileDescription`, langs[0], langs[1])
	if windows.VerQueryValue(block, key, unsafe.Pointer(&text), &n) != nil || text == nil || n == 0 {
		return ""
	}
	return windows.UTF16ToString(unsafe.Slice(text, n))
}
