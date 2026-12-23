package main

/*
	Task Manager

	The back end of the Task Manager WebApp (web/Task Manager). Everyone sees
	how busy the host is and the AGI scripts they run themselves, and may stop
	those. Administrators also see the scripts of everyone and the processes of
	the host; the latter are for looking at only.

	  GET  /system/taskmgr/info       what hardly changes: processor, disks, ...
	  GET  /system/taskmgr/perf       samples since the one numbered "since"
	  GET  /system/taskmgr/processes  scripts that run or have just ended, and
	                                  host processes
	  POST /system/taskmgr/stop       stop scripts by their execids

	The measuring is done by mod/info/perfmon and mod/info/procinfo, the
	scripts are tracked by mod/agi (agi.vm_registry.go). With
	-allow_hardware_management=false nothing about the host is told, only the
	scripts are left.
*/

import (
	"compress/gzip"
	"encoding/json"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/agi"
	"imuslab.com/arozos/mod/info/perfmon"
	"imuslab.com/arozos/mod/info/procinfo"
	"imuslab.com/arozos/mod/info/usageinfo"
	module "imuslab.com/arozos/mod/modules"
	prout "imuslab.com/arozos/mod/prouter"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

const taskManagerModule = "Task Manager"

// taskManager answers the requests of the Task Manager
type taskManager struct {
	monitor *perfmon.Monitor //nil when the host is to be kept secret
	sampler *procinfo.Sampler

	mu    sync.Mutex
	hosts []taskHostProcess //the last list of host processes, shared by all viewers
	at    time.Time
	err   error
}

// hostListMaxAge keeps several viewers from sampling the processes one after
// the other, which would also make the CPU figures jump
const hostListMaxAge = 800 * time.Millisecond

// taskScript is a running AGI script as the Task Manager shows it
type taskScript struct {
	agi.VMInfo
	App     string `json:"app"`     //WebApp it belongs to, "" for other scripts
	AppIcon string `json:"appIcon"` //
}

// taskHostProcess is a process of the host
type taskHostProcess struct {
	PID         int32   `json:"pid"`
	PPID        int32   `json:"ppid"`
	Name        string  `json:"name"`
	Description string  `json:"description,omitempty"`
	User        string  `json:"user"`
	Command     string  `json:"command,omitempty"`
	State       string  `json:"state,omitempty"`
	Suspended   bool    `json:"suspended,omitempty"`
	CPU         float64 `json:"cpu"` //percent of all processors
	CPUTime     float64 `json:"cpuTime"`
	Memory      uint64  `json:"memory"` //bytes not shared with other processes
	Threads     int32   `json:"threads"`
	Handles     uint32  `json:"handles,omitempty"`
	Started     int64   `json:"started"`
	Self        bool    `json:"self,omitempty"` //ArozOS itself
}

// maxTaskCommand is the longest command line sent with every update
const maxTaskCommand = 260

func TaskManagerInit() {
	t := &taskManager{}
	if *allow_hardware_management {
		t.monitor, t.sampler = perfmon.New(), procinfo.NewSampler()
	}
	router := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  taskManagerModule,
		AdminOnly:   false,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	router.HandleFunc("/system/taskmgr/info", t.handleInfo)
	router.HandleFunc("/system/taskmgr/perf", t.handlePerformance)
	router.HandleFunc("/system/taskmgr/processes", t.handleProcesses)
	router.HandleFunc("/system/taskmgr/stop", t.handleStop)
}

// signedIn returns the user of a request, or answers it
func (t *taskManager) signedIn(w http.ResponseWriter, r *http.Request) (*user.User, bool) {
	userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		utils.SendErrorResponse(w, "User not logged in")
		return nil, false
	}
	if moduleHandler.IsModuleDisabled(taskManagerModule) {
		utils.SendErrorResponse(w, "The Task Manager is switched off")
		return nil, false
	}
	return userinfo, true
}

func (t *taskManager) handleInfo(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := t.signedIn(w, r)
	if !ok {
		return
	}
	out := struct {
		Username string         `json:"username"`
		IsAdmin  bool           `json:"isAdmin"`
		HostOS   string         `json:"hostOS"`
		Host     bool           `json:"host"` //false when only scripts are shown
		Facts    *perfmon.Facts `json:"facts"`
	}{Username: userinfo.Username, IsAdmin: userinfo.IsAdmin(), Host: t.monitor != nil}
	if t.monitor != nil {
		facts := factsFor(t.monitor.Facts(), userinfo.IsAdmin())
		out.Facts, out.HostOS = &facts, runtime.GOOS
	}
	sendCompressedJSON(w, r, out)
}

// factsFor leaves out what is of no concern to people who only use the
// server: its addresses and where its disks are mounted
func factsFor(facts perfmon.Facts, isAdmin bool) perfmon.Facts {
	if isAdmin {
		return facts
	}
	disks, nets := make([]perfmon.DiskFact, len(facts.Disks)), make([]perfmon.NetFact, len(facts.Nets))
	for i, d := range facts.Disks {
		d.Volumes = []string{}
		disks[i] = d
	}
	for i, n := range facts.Nets {
		n.MAC, n.Addresses = "", []string{}
		nets[i] = n
	}
	facts.Disks, facts.Nets = disks, nets
	return facts
}

func (t *taskManager) handlePerformance(w http.ResponseWriter, r *http.Request) {
	if _, ok := t.signedIn(w, r); !ok {
		return
	}
	if t.monitor == nil {
		utils.SendErrorResponse(w, "Information about the host is switched off on this server")
		return
	}
	since, _ := utils.GetPara(r, "since")
	seq, _ := strconv.ParseUint(since, 10, 64)
	fast, _ := utils.GetPara(r, "fast")
	samples, err := t.monitor.Since(seq, fast == "true")
	if err != nil {
		utils.SendErrorResponse(w, "Cannot measure this host: "+err.Error())
		return
	}
	sendCompressedJSON(w, r, struct {
		Now     int64            `json:"now"` //unix milliseconds on this server
		Samples []perfmon.Sample `json:"samples"`
	}{time.Now().UnixMilli(), samples})
}

func (t *taskManager) handleProcesses(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := t.signedIn(w, r)
	if !ok {
		return
	}
	out := struct {
		Now       int64             `json:"now"`
		Scripts   []taskScript      `json:"scripts"`
		Finished  []taskScript      `json:"finished"` //scripts that ended a moment ago
		Host      []taskHostProcess `json:"host"`     //null for users who may not see them
		HostError string            `json:"hostError,omitempty"`
	}{Now: time.Now().UnixMilli()}
	_, logical := usageinfo.GetCPUCounts()
	out.Scripts = describeScripts(AGIGateway.ListRuntimes(userinfo.Username, userinfo.IsAdmin()), moduleHandler.LoadedModule, logical)
	out.Finished = describeScripts(AGIGateway.RecentRuntimes(userinfo.Username, userinfo.IsAdmin()), moduleHandler.LoadedModule, logical)
	if userinfo.IsAdmin() && t.sampler != nil {
		list, err := t.hostProcesses(logical)
		if err != nil {
			out.HostError = err.Error()
		}
		out.Host = list
	}
	sendCompressedJSON(w, r, out)
}

// describeScripts adds the WebApp each script belongs to, and turns its CPU
// use into the share of the whole host that the Task Manager shows
func describeScripts(running []agi.VMInfo, modules []*module.ModuleInfo, logical int) []taskScript {
	out := make([]taskScript, 0, len(running))
	for _, v := range running {
		s := taskScript{VMInfo: v}
		folder, name := scriptOwner(v.ScriptFile)
		s.ScriptFile = name
		if folder != "" {
			s.App, s.AppIcon = appOfFolder(folder, modules)
		}
		if s.CPU > 0 && logical > 1 {
			s.CPU /= float64(logical)
		}
		out = append(out, s)
	}
	return out
}

// scriptOwner splits the path of a script into the folder of its WebApp and
// the rest. Scripts from elsewhere only keep their file name: where the
// server stores the files of its users is nobody's business.
func scriptOwner(script string) (folder, name string) {
	script = path.Clean(strings.ReplaceAll(filepath.ToSlash(script), `\`, "/"))
	if rest, ok := strings.CutPrefix(script, "web/"); ok {
		if folder, name, ok := strings.Cut(rest, "/"); ok {
			return folder, name
		}
		return "", rest
	}
	return "", path.Base(script)
}

// appOfFolder names the WebApp in a folder of the web root. A folder with
// several (Office) goes by its own name.
func appOfFolder(folder string, modules []*module.ModuleInfo) (name, icon string) {
	name = folder
	found := 0
	for _, m := range modules {
		if m.SourceFolder != "web/"+folder && !strings.HasPrefix(m.StartDir, folder+"/") {
			continue
		}
		found++
		if found == 1 {
			name, icon = m.Name, m.IconPath
		} else {
			name = folder
		}
	}
	return name, icon
}

func (t *taskManager) hostProcesses(logical int) ([]taskHostProcess, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.at.IsZero() && time.Since(t.at) < hostListMaxAge {
		return t.hosts, t.err
	}
	list, err := t.sampler.Sample(0)
	t.hosts, t.err, t.at = taskHostList(list, logical, int32(os.Getpid())), err, time.Now()
	return t.hosts, t.err
}

func taskHostList(list []procinfo.Process, logical int, self int32) []taskHostProcess {
	out := make([]taskHostProcess, 0, len(list))
	for _, p := range list {
		if p.PID == 0 {
			continue //what Windows calls the idle process is none
		}
		h := taskHostProcess{
			PID: p.PID, PPID: p.PPID, Name: p.Name, Description: p.Description, User: p.User, Command: p.Command, State: p.State,
			Suspended: p.Suspended, CPU: p.CPU / float64(max(logical, 1)), CPUTime: p.Time, Memory: p.Private, Threads: p.Threads,
			Handles: p.Handles, Started: p.Started, Self: p.PID == self,
		}
		if len(h.Command) > maxTaskCommand {
			h.Command = strings.ToValidUTF8(h.Command[:maxTaskCommand], "") + "..."
		}
		out = append(out, h)
	}
	return out
}

// handleStop ends AGI scripts. The registry checks that users only stop their
// own; host processes cannot be stopped here.
func (t *taskManager) handleStop(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := t.signedIn(w, r)
	if !ok {
		return
	}
	if r.Method != http.MethodPost {
		utils.SendErrorResponse(w, "Use POST")
		return
	}
	if !CSRFTokenManager.HandleTokenValidation(w, r) {
		utils.SendErrorResponse(w, "Invalid CSRF token")
		return
	}
	text, err := utils.PostPara(r, "execids")
	var ids []string
	if err != nil || json.Unmarshal([]byte(text), &ids) != nil || len(ids) == 0 {
		utils.SendErrorResponse(w, "execids must be a JSON array of script IDs")
		return
	}
	out := struct {
		Stopped int      `json:"stopped"`
		Failed  []string `json:"failed"`
	}{Failed: []string{}}
	for _, id := range ids {
		if err := AGIGateway.StopRuntime(id, userinfo.Username, userinfo.IsAdmin()); err != nil {
			out.Failed = append(out.Failed, id)
			continue
		}
		out.Stopped++
	}
	sendCompressedJSON(w, r, out)
}

// sendCompressedJSON answers with JSON, compressed when the browser takes it:
// lists of processes and devices are asked for often and shrink to a tenth
func sendCompressedJSON(w http.ResponseWriter, r *http.Request, v interface{}) {
	js, err := json.Marshal(v)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Add("Vary", "Accept-Encoding")
	if len(js) < 1400 || !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		w.Write(js)
		return
	}
	w.Header().Set("Content-Encoding", "gzip")
	z, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
	defer z.Close()
	z.Write(js)
}
