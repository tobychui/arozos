package qemu

/*
	fake_test.go

	Test doubles: a fake QMP server on a unix socket and a fake platform whose
	"QEMU processes" are such servers. With them the whole manager runs
	(create, start, power actions, crash, re-adoption) without QEMU.
*/

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type qmpCall struct {
	Execute   string          `json:"execute"`
	Arguments json.RawMessage `json:"arguments"`
	ID        json.RawMessage `json:"id"`
}

// qmpHandler answers one command: a return value or an error, plus events to
// send after the reply, and whether to hang up afterwards.
type qmpHandler func(cmd string, args json.RawMessage) (ret interface{}, qerr *QMPError, events []string, hangup bool)

type fakeQMP struct {
	ln      net.Listener
	handler qmpHandler
	mu      sync.Mutex
	conns   []net.Conn
	closed  bool
}

func startFakeQMP(t *testing.T, path string, h qmpHandler) *fakeQMP {
	t.Helper()
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("listen %s: %v", path, err)
	}
	f := &fakeQMP{ln: ln, handler: h}
	go f.serve()
	return f
}

func (f *fakeQMP) serve() {
	for {
		c, err := f.ln.Accept()
		if err != nil {
			return
		}
		f.mu.Lock()
		f.conns = append(f.conns, c)
		f.mu.Unlock()
		go f.session(c)
	}
}

func (f *fakeQMP) send(c net.Conn, v interface{}) {
	b, _ := json.Marshal(v)
	c.Write(append(b, '\n'))
}

func (f *fakeQMP) session(c net.Conn) {
	f.send(c, map[string]interface{}{"QMP": map[string]interface{}{
		"version":      map[string]interface{}{"qemu": map[string]int{"major": 7, "minor": 2, "micro": 0}},
		"capabilities": []string{"oob"}}})
	dec := json.NewDecoder(bufio.NewReader(c))
	for {
		var call qmpCall
		if err := dec.Decode(&call); err != nil {
			c.Close()
			return
		}
		if call.Execute == "qmp_capabilities" {
			f.send(c, map[string]interface{}{"return": map[string]interface{}{}})
			continue
		}
		ret, qerr, events, hangup := f.handler(call.Execute, call.Arguments)
		reply := map[string]interface{}{"id": call.ID}
		if qerr != nil {
			reply["error"] = qerr
		} else {
			if ret == nil {
				ret = map[string]interface{}{}
			}
			reply["return"] = ret
		}
		f.send(c, reply)
		for _, ev := range events {
			f.send(c, map[string]interface{}{"event": ev, "data": map[string]interface{}{},
				"timestamp": map[string]int64{"seconds": time.Now().Unix(), "microseconds": 0}})
		}
		if hangup {
			f.Close()
			return
		}
	}
}

// Close stops listening and drops every client, like QEMU exiting.
func (f *fakeQMP) Close() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closed {
		return
	}
	f.closed = true
	f.ln.Close()
	for _, c := range f.conns {
		c.Close()
	}
}

// event sends an asynchronous event to every client.
func (f *fakeQMP) event(name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.conns {
		f.send(c, map[string]interface{}{"event": name, "data": map[string]interface{}{"guest": true},
			"timestamp": map[string]int64{"seconds": time.Now().Unix(), "microseconds": 0}})
	}
}

// Drop disconnects the clients but keeps listening, like a broken connection.
func (f *fakeQMP) Drop() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.conns {
		c.Close()
	}
	f.conns = nil
}

// ---------------------------------------------------------------- platform ---

type fakeProc struct {
	cmdline string
	blank   int // reads left that see an empty command line (still loading its program)
	alive   bool
	paused  bool
	qmp     *fakeQMP
	ln      net.Listener      // TPM socket
	rules   map[string]bool   // host forward sources (proto:bind:port) of the user network
	hmp     []string          // human monitor commands received
	calls   []string          // disc and disk commands with their arguments
	nodes   map[string]string // block node name -> image file
	jobs    map[string]string // QMP job id -> error ("" when it worked)
}

type fakePlatform struct {
	t           *testing.T
	mu          sync.Mutex
	host        HostInfo
	procs       map[int]*fakeProc
	next        int
	launches    []QEMULaunch
	tpms        []TPMLaunch
	failNext    string        // QEMU "prints" this and exits at once
	blankReads  int           // a started QEMU shows an empty command line for this many reads
	agent       string        // guest agent: "" none, "ok", "refuse" (errors on shutdown), "silent" (never answers)
	convertGate chan struct{} // when set, ConvertImage waits for it
	converts    []string      // "src -> dst (outFormat)"
	resizes     []string
	shutting    bool
	runtimeBase string
	reachable   bool
}

func newFakePlatform(t *testing.T) *fakePlatform {
	dir := t.TempDir()
	code := filepath.Join(dir, "CODE.fd")
	vars := filepath.Join(dir, "VARS.fd")
	os.WriteFile(code, []byte("code"), 0644)
	os.WriteFile(vars, []byte("vars"), 0644)
	fw := []*Firmware{
		{Descriptor: "50-sb.json", Interfaces: []string{"uefi"}, Executable: code, NVRAMTemplate: vars,
			Archs: []string{ArchX86}, Machines: []string{"pc-q35-*"}, Features: []string{"secure-boot", "enrolled-keys", "requires-smm"}},
		{Descriptor: "60-plain.json", Interfaces: []string{"uefi"}, Executable: code, NVRAMTemplate: vars,
			Archs: []string{ArchX86}, Machines: []string{"pc-q35-*"}},
	}
	devices := map[string]bool{}
	for _, d := range requiredDevices(ArchX86) {
		devices[d] = true
	}
	return &fakePlatform{t: t, procs: map[int]*fakeProc{}, next: 1000, host: HostInfo{
		Supported: true, OS: "linux", Arch: ArchX86, QemuPath: "/fake/qemu-system-x86_64", QemuVersion: "7.2.0",
		QemuImgPath: "/fake/qemu-img", QemuImgVersion: "7.2.0", Accelerators: []string{"tcg", "kvm"},
		KVMDevice: true, KVM: true, Sandbox: true, Machine: "pc-q35-7.2", Devices: devices, Firmware: fw,
		SwtpmPath: "/fake/swtpm", SwtpmVersion: "0.7.1", Systemd: true, CPUThreads: 8, MemoryMiB: 16384,
	}}
}

func (p *fakePlatform) DetectHost() *HostInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	h := p.host
	h.finish()
	return &h
}

func (p *fakePlatform) CreateDisk(_, path string, size int) error {
	return os.WriteFile(path, []byte("qcow2 disk"), 0640)
}

func (p *fakePlatform) ConvertToQcow2(_, src, dst string) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, b, 0640)
}

// DiskInfo of the fake: the format comes from the extension, the virtual size
// from a "size:<bytes>" first line, "ref:<path>" lines are files it names and
// "snap:<tag>:<memory bytes>" lines its internal snapshots.
func (p *fakePlatform) DiskInfo(_, path string) (DiskInfo, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return DiskInfo{}, err
	}
	if strings.HasPrefix(string(b), "notimage") {
		return DiskInfo{}, os.ErrInvalid
	}
	format := map[string]string{".qcow2": "qcow2", ".img": "raw", ".raw": "raw", ".vmdk": "vmdk", ".vdi": "vdi", ".vhdx": "vhdx", ".dmg": "dmg"}[filepath.Ext(path)]
	d := DiskInfo{Format: format, VirtualSize: 20 << 30, ActualSize: int64(len(b)), References: []string{}}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, "size:") {
			d.VirtualSize, _ = strconv.ParseInt(strings.TrimPrefix(line, "size:"), 10, 64)
		}
		if strings.HasPrefix(line, "ref:") {
			d.References = append(d.References, strings.TrimPrefix(line, "ref:"))
		}
		if f := strings.Split(line, ":"); len(f) == 3 && f[0] == "snap" {
			n, _ := strconv.ParseInt(f[2], 10, 64)
			d.Snapshots = append(d.Snapshots, ImageSnapshot{Tag: f[1], VMStateSize: n})
		}
	}
	return d, nil
}

// fakeSnap adds, checks or removes a "snap:" line of a fake image.
func fakeSnap(path, op, tag string, vmstate int64) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	lines, has := []string{}, false
	for _, line := range strings.Split(strings.TrimRight(string(b), "\n"), "\n") {
		if strings.HasPrefix(line, "snap:"+tag+":") {
			has = true
			if op == SnapDelete {
				continue
			}
		}
		lines = append(lines, line)
	}
	switch {
	case op == SnapCreate && has:
		return errors.New("snapshot exists")
	case op == SnapCreate:
		lines = append(lines, "snap:"+tag+":"+strconv.FormatInt(vmstate, 10))
	case !has:
		return errors.New("Snapshot '" + tag + "' does not exist in one or more devices")
	}
	return os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0640)
}

func (p *fakePlatform) Snapshot(_, path, op, tag string) error {
	if !snapTagPattern.MatchString(tag) {
		return errors.New("bad tag")
	}
	return fakeSnap(path, op, tag, 0)
}

func (p *fakePlatform) ResizeDisk(_, path, format string, size int64) error {
	p.mu.Lock()
	p.resizes = append(p.resizes, filepath.Base(path)+" "+format+" "+strconv.FormatInt(size, 10))
	p.mu.Unlock()
	return os.WriteFile(path, []byte("size:"+strconv.FormatInt(size, 10)), 0640)
}

func (p *fakePlatform) ConvertImage(_, src, format, dst, out string, progress func(float64)) error {
	p.mu.Lock()
	p.converts = append(p.converts, filepath.Base(src)+" -> "+filepath.Base(dst)+" ("+out+")")
	p.mu.Unlock()
	progress(10)
	if p.convertGate != nil {
		<-p.convertGate
	}
	progress(60)
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	progress(100)
	// Internal snapshots are not copied.
	kept := []string{}
	for _, line := range strings.Split(string(b), "\n") {
		if !strings.HasPrefix(line, "snap:") {
			kept = append(kept, line)
		}
	}
	return os.WriteFile(dst, []byte(strings.Join(kept, "\n")), 0640)
}

// argAfter returns the value after flag in args.
func argAfter(args []string, flag string) string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag {
			return args[i+1]
		}
	}
	return ""
}

func (p *fakePlatform) StartQEMU(l QEMULaunch) (int, error) {
	p.mu.Lock()
	p.launches = append(p.launches, l)
	p.next++
	pid := p.next
	proc := &fakeProc{cmdline: strings.Join(append([]string{l.Binary}, l.Args...), " "), blank: p.blankReads, alive: true, rules: map[string]bool{},
		nodes: map[string]string{}, jobs: map[string]string{}}
	files := map[string]string{}
	for i := 0; i+1 < len(l.Args); i++ {
		if l.Args[i] != "-blockdev" {
			continue
		}
		var b struct {
			Driver, Filename, File string
			Node                   string `json:"node-name"`
		}
		json.Unmarshal([]byte(l.Args[i+1]), &b)
		if b.Driver == "file" {
			files[b.Node] = b.Filename
		} else if b.File != "" {
			proc.nodes[b.Node] = files[b.File]
		}
	}
	for _, part := range strings.Split(argAfter(l.Args, "-netdev"), ",") {
		if strings.HasPrefix(part, "hostfwd=") {
			rule := strings.TrimPrefix(part, "hostfwd=")
			proc.rules[rule[:strings.Index(rule, "-")]] = true
		}
	}
	p.procs[pid] = proc
	fail := p.failNext
	p.failNext = ""
	p.mu.Unlock()

	if fail != "" {
		appendLog(l.LogPath, fail)
		p.mu.Lock()
		proc.alive = false
		p.mu.Unlock()
		return pid, nil
	}
	sock := strings.TrimPrefix(strings.SplitN(argAfter(l.Args, "-qmp"), ",server", 2)[0], "unix:")
	os.WriteFile(argAfter(l.Args, "-pidfile"), []byte(strconv.Itoa(pid)+"\n"), 0600)
	if mode := p.agent; mode != "" {
		qga := strings.TrimPrefix(strings.SplitN(strings.SplitN(argAfter(l.Args, "-chardev"), "path=", 2)[1], ",", 2)[0], "")
		p.startFakeAgent(qga, mode, proc)
	}
	proc.qmp = startFakeQMP(p.t, sock, func(cmd string, args json.RawMessage) (interface{}, *QMPError, []string, bool) {
		p.mu.Lock()
		defer p.mu.Unlock()
		switch cmd {
		case "query-status":
			if proc.paused {
				return map[string]interface{}{"status": "paused", "running": false}, nil, nil, false
			}
			return map[string]interface{}{"status": "running", "running": true}, nil, nil, false
		case "stop":
			proc.paused = true
			return nil, nil, []string{"STOP"}, false
		case "cont":
			proc.paused = false
			return nil, nil, []string{"RESUME"}, false
		case "system_reset":
			return nil, nil, []string{"RESET"}, false
		case "system_powerdown":
			// The guest powers off at once: SHUTDOWN, then QEMU exits.
			proc.alive = false
			return nil, nil, []string{"POWERDOWN", "SHUTDOWN"}, true
		case "quit":
			proc.alive = false
			return nil, nil, []string{"SHUTDOWN"}, true
		case "query-blockstats":
			return []map[string]interface{}{{"qdev": "disk0-dev", "stats": map[string]uint64{"rd_bytes": 4096, "wr_bytes": 8192}}}, nil, nil, false
		case "human-monitor-command":
			// hostfwd_add / hostfwd_remove, answered like QEMU 7.2 does.
			var a struct {
				Line string `json:"command-line"`
			}
			json.Unmarshal(args, &a)
			proc.hmp = append(proc.hmp, a.Line)
			f := strings.Fields(a.Line)
			switch {
			case len(f) == 3 && f[0] == "hostfwd_add":
				src := f[2][:strings.Index(f[2], "-")]
				if proc.rules[src] || strings.Contains(f[2], "-:9999") {
					return "Could not set up host forwarding rule '" + f[2] + "'\r\n", nil, nil, false
				}
				proc.rules[src] = true
				return "", nil, nil, false
			case len(f) == 3 && f[0] == "hostfwd_remove":
				if !proc.rules[f[2]] {
					return "host forwarding rule for " + f[2] + " not found\r\n", nil, nil, false
				}
				delete(proc.rules, f[2])
				return "host forwarding rule for " + f[2] + " removed\r\n", nil, nil, false
			}
			return "unknown command: '" + a.Line + "'\r\n", nil, nil, false
		case "snapshot-save", "snapshot-load", "snapshot-delete":
			var a struct {
				Job     string   `json:"job-id"`
				Tag     string   `json:"tag"`
				VMState string   `json:"vmstate"`
				Devices []string `json:"devices"`
			}
			json.Unmarshal(args, &a)
			proc.calls = append(proc.calls, cmd+" "+string(args))
			op := map[string]string{"snapshot-save": SnapCreate, "snapshot-load": SnapApply, "snapshot-delete": SnapDelete}[cmd]
			jerr := ""
			for _, node := range a.Devices {
				var size int64
				if node == a.VMState && op == SnapCreate {
					size = 1 << 20
				}
				if err := fakeSnap(proc.nodes[node], op, a.Tag, size); err != nil {
					jerr = err.Error()
				}
			}
			proc.jobs[a.Job] = jerr
			return map[string]interface{}{}, nil, []string{"JOB_STATUS_CHANGE"}, false
		case "query-jobs":
			list := []map[string]string{}
			for id, jerr := range proc.jobs {
				j := map[string]string{"id": id, "status": "concluded"}
				if jerr != "" {
					j["error"] = jerr
				}
				list = append(list, j)
			}
			return list, nil, nil, false
		case "job-dismiss":
			var a struct{ ID string }
			json.Unmarshal(args, &a)
			delete(proc.jobs, a.ID)
			return map[string]interface{}{}, nil, nil, false
		case "add-fd", "blockdev-change-medium", "eject", "remove-fd", "block_resize":
			proc.calls = append(proc.calls, cmd+" "+string(args))
			if cmd == "add-fd" {
				return map[string]int{"fd": 40 + len(proc.calls), "fdset-id": len(proc.calls)}, nil, nil, false
			}
			return nil, nil, nil, false
		case "screendump":
			var a struct{ Filename string }
			json.Unmarshal(args, &a)
			os.WriteFile(a.Filename, testPNG(64, 48), 0600)
			return nil, nil, nil, false
		}
		return nil, &QMPError{Class: "CommandNotFound", Desc: "The command " + cmd + " has not been found"}, nil, false
	})
	return pid, nil
}

func (p *fakePlatform) StartTPM(l TPMLaunch) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tpms = append(p.tpms, l)
	ln, err := net.Listen("unix", l.Socket)
	if err != nil {
		return 0, err
	}
	p.next++
	p.procs[p.next] = &fakeProc{cmdline: "swtpm socket", alive: true, ln: ln}
	os.WriteFile(l.PidFile, []byte(strconv.Itoa(p.next)), 0600)
	return p.next, nil
}

func (p *fakePlatform) Alive(pid int, marker string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	proc := p.procs[pid]
	if proc == nil {
		return false
	}
	cmdline := proc.cmdline
	if proc.blank > 0 {
		proc.blank--
		cmdline = ""
	}
	return proc.alive && strings.Contains(cmdline, marker)
}

func (p *fakePlatform) CPUTicks(pid int) (uint64, error) {
	return uint64(time.Now().UnixNano() / 1e7), nil
}

func (p *fakePlatform) RSS(int) (int64, error) { return 512 << 20, nil }

// Signal kills a fake process; a QEMU dies without a SHUTDOWN event.
func (p *fakePlatform) Signal(pid int, kill bool) error {
	p.mu.Lock()
	proc := p.procs[pid]
	if proc != nil {
		proc.alive = false
	}
	p.mu.Unlock()
	if proc == nil {
		return os.ErrNotExist
	}
	if proc.qmp != nil {
		proc.qmp.Close()
	}
	if proc.ln != nil {
		proc.ln.Close()
	}
	return nil
}

// crash ends a VM's QEMU without a clean shutdown.
func (p *fakePlatform) crash(pid int) { p.Signal(pid, true) }

func (p *fakePlatform) FreeSpace(string) (uint64, uint64, bool) { return 100 << 30, 200 << 30, true }
func (p *fakePlatform) HostShuttingDown() bool                  { return p.shutting }
func (p *fakePlatform) OwnUnit() string                         { return "arozos.service" }
func (p *fakePlatform) Chown(string, int, int) error            { return nil }
func (p *fakePlatform) LookupAccount(string) (int, int, error)  { return 1000, 1000, nil }
func (p *fakePlatform) RuntimeBase() string                     { return p.runtimeBase }
func (p *fakePlatform) Reachable(string, int, int) bool         { return p.reachable }

func testPNG(w, h int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{uint8(x), uint8(y), 128, 255})
		}
	}
	var buf bytes.Buffer
	png.Encode(&buf, img)
	return buf.Bytes()
}

// shortTempDir returns a temp folder with a path short enough for unix sockets.
func shortTempDir(t *testing.T) string {
	t.Helper()
	d, err := os.MkdirTemp("", "vmt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	return d
}

// eventually polls cond for up to d.
func eventually(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// startFakeAgent plays the guest agent on the VM's qga socket.
func (p *fakePlatform) startFakeAgent(path, mode string, proc *fakeProc) {
	ln, err := net.Listen("unix", path)
	if err != nil {
		p.t.Fatalf("agent socket: %v", err)
	}
	go func() {
		<-time.After(time.Hour)
	}()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				// A stale answer from an earlier session waits in the channel.
				c.Write([]byte("\xff{\"return\": 12345}\n"))
				r := bufio.NewReader(c)
				for {
					line, err := r.ReadBytes('\n')
					if err != nil {
						return
					}
					if mode == "silent" {
						continue
					}
					var cmd struct {
						Execute   string `json:"execute"`
						Arguments struct {
							ID int64 `json:"id"`
						} `json:"arguments"`
					}
					json.Unmarshal(bytes.TrimLeft(line, "\xff"), &cmd)
					switch cmd.Execute {
					case "guest-sync-delimited":
						fmt.Fprintf(c, "\xff{\"return\": %d}\n", cmd.Arguments.ID)
					case "guest-get-osinfo":
						c.Write([]byte(`{"return": {"pretty-name": "Debian GNU/Linux 13 (trixie)"}}` + "\n"))
					case "guest-network-get-interfaces":
						c.Write([]byte(`{"return": [{"name": "lo", "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "127.0.0.1"}]},` +
							`{"name": "enp1s0", "ip-addresses": [{"ip-address-type": "ipv6", "ip-address": "fe80::5054:ff:fe12:3456"},` +
							`{"ip-address-type": "ipv4", "ip-address": "10.0.2.15"}]}]}` + "\n"))
					case "guest-shutdown":
						if mode == "refuse" {
							c.Write([]byte(`{"error": {"class": "GenericError", "desc": "shutdown is not allowed"}}` + "\n"))
							continue
						}
						// The guest powers off: QEMU reports it and exits.
						p.mu.Lock()
						proc.alive = false
						q := proc.qmp
						p.mu.Unlock()
						if q != nil {
							q.event("SHUTDOWN")
							q.Close()
						}
						ln.Close()
						return
					}
				}
			}(c)
		}
	}()
}
