package agi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/info/threadtime"
	"imuslab.com/arozos/mod/utils"
)

/*
AGI VM Registry

Tracks every Otto VM that is actively executing a script so that
administrators (and users for their own scripts) can inspect running
VMs, see how busy they are, and force-stop any that are stuck in an
infinite loop or otherwise unresponsive. The Task Manager WebApp and the
AGI Runtimes settings page show it.

Stopping (VMRecord.stop) does two things:

  - It sends a function into the VM's interrupt channel. Otto checks that
    channel between JS operations and calls what it finds, which panics out
    of the script. Otto lets a script catch such a panic like any other
    error, so the function puts itself back into the channel before it
    panics: the catch block, and whatever runs after it, is interrupted
    again until nothing of the script is left on the stack.
  - It cancels the script's context (Gateway.scriptContext), which ends the
    native calls that wait: delay(), websocket.read() and the http library.
    A new native function that may wait for long should watch it too.

The runners below look at VMRecord.reason after the script ended, not at the
panic, as Otto may have turned that into an ordinary script error.

A running script is locked to one operating system thread, whose processor
time (mod/info/threadtime) is the script's.

Most scripts end within milliseconds, too fast to ever be seen in a list that
is read once a second. The last run of each is remembered for a few seconds
(RecentRuntimes), so the Task Manager can show that it ran.
*/

// errForceStop is why a script a user stopped has ended.
var errForceStop = errors.New("errForceStop")

// What started a script, as shown in the Task Manager
const (
	RuntimeKindApp        = "app"        //a WebApp's front end
	RuntimeKindAPI        = "api"        //script text sent with a token, e.g. by a subservice
	RuntimeKindServerless = "serverless" //an external endpoint or a personal web page
	RuntimeKindScheduled  = "scheduled"  //the task scheduler
	RuntimeKindJob        = "job"        //a cluster job
)

// VMRecord holds metadata about one live AGI VM instance.
type VMRecord struct {
	ExecID      string
	ScriptFile  string
	Username    string
	Kind        string //one of the RuntimeKind constants
	StartTime   time.Time
	interruptCh chan func() // alias to vm.Interrupt — never nil after registration

	id     int64      //short number shown as its process id
	vm     *otto.Otto //nil in tests
	ctx    context.Context
	cancel context.CancelFunc

	stopping atomic.Pointer[error] //why it is being stopped, nil while it may run

	usage   sync.Mutex
	thread  *threadtime.Thread //nil when its processor time cannot be read
	base    time.Duration      //what the thread had used before this script
	lastAt  time.Time
	lastCPU time.Duration
	percent float64
}

// VMInfo is the JSON-serialisable view of a VMRecord sent to API callers.
type VMInfo struct {
	ID             int64   `json:"id"`
	ExecID         string  `json:"execID"`
	ScriptFile     string  `json:"scriptFile"`
	Username       string  `json:"username"`
	Kind           string  `json:"kind"`
	StartTime      int64   `json:"startTime"`      // Unix seconds
	ElapsedSeconds int64   `json:"elapsedSeconds"` // seconds since StartTime
	Stopping       bool    `json:"stopping"`       // asked to stop, waiting for a native call to return
	CPU            float64 `json:"cpu"`            // percent of one processor lately, -1 when unknown
	CPUTime        float64 `json:"cpuTime"`        // processor seconds used so far, -1 when unknown

	//Only of scripts that have ended (RecentRuntimes)
	Ended    int64 `json:"ended,omitempty"`    // Unix milliseconds
	Duration int64 `json:"duration,omitempty"` // milliseconds it ran for
}

// minUsageInterval is the shortest time a CPU percentage is measured over;
// several viewers share the readings
const minUsageInterval = 700 * time.Millisecond

// How long the last run of a script is remembered, and of how many scripts
const (
	recentRuntimeAge = 10 * time.Second
	recentRuntimeMax = 200
)

func toVMInfo(rec *VMRecord, now time.Time) VMInfo {
	percent, used := rec.cpuUsage(now)
	return VMInfo{
		ID:             rec.id,
		ExecID:         rec.ExecID,
		ScriptFile:     rec.ScriptFile,
		Username:       rec.Username,
		Kind:           rec.Kind,
		StartTime:      rec.StartTime.Unix(),
		ElapsedSeconds: int64(now.Sub(rec.StartTime).Seconds()),
		Stopping:       rec.reason() != nil,
		CPU:            percent,
		CPUTime:        used,
	}
}

// reason is why the script is being stopped, nil when it is not
func (rec *VMRecord) reason() error {
	if p := rec.stopping.Load(); p != nil {
		return *p
	}
	return nil
}

// stop ends the script for the given reason. The first reason counts;
// stopping a script again changes nothing.
func (rec *VMRecord) stop(reason error) {
	if !rec.stopping.CompareAndSwap(nil, &reason) {
		return
	}
	rec.cancel()
	rec.arm()
}

// arm leaves interrupt for the VM to find. A full channel means the VM is
// about to run something else that ends the script, such as exit(); the
// runners check the reason after it.
func (rec *VMRecord) arm() {
	select {
	case rec.interruptCh <- rec.interrupt:
	default:
	}
}

// interrupt runs on the goroutine of the VM, between two JS operations
func (rec *VMRecord) interrupt() {
	rec.arm()
	panic(rec.reason())
}

// cpuUsage is the processor use since the previous reading in percent of one
// processor, and the processor seconds used so far; -1 for what is unknown
func (rec *VMRecord) cpuUsage(now time.Time) (float64, float64) {
	rec.usage.Lock()
	defer rec.usage.Unlock()
	if rec.thread == nil {
		return -1, -1
	}
	total, err := rec.thread.CPUTime()
	if err != nil {
		return -1, -1
	}
	used := total - rec.base
	since := now.Sub(rec.lastAt)
	switch {
	case since >= minUsageInterval:
		rec.percent = percentOf(used-rec.lastCPU, since)
		rec.lastAt, rec.lastCPU = now, used
	case rec.lastAt.Equal(rec.StartTime):
		//Just started: over the whole interval, or its first milliseconds
		//would read as a busy processor
		rec.percent = percentOf(used, minUsageInterval)
	}
	return rec.percent, used.Seconds()
}

// percentOf is the share of one processor used over a time
func percentOf(used, over time.Duration) float64 {
	return max(0, min(float64(used)/float64(over)*100, 100))
}

// vmRegistry is a goroutine-safe map of execID --> *VMRecord.
type vmRegistry struct {
	mu      sync.RWMutex
	records map[string]*VMRecord
	byVM    map[*otto.Otto]*VMRecord
	lastID  int64
	recent  map[recentKey]VMInfo //the last run of scripts that ended lately
}

// recentKey is what runs of the same script have in common
type recentKey struct{ script, username, kind string }

func newVMRegistry() *vmRegistry {
	return &vmRegistry{records: make(map[string]*VMRecord), byVM: make(map[*otto.Otto]*VMRecord), recent: make(map[recentKey]VMInfo)}
}

// register adds a record.  Called just before vm.Run() in each Execute* path.
func (r *vmRegistry) register(rec *VMRecord) {
	if rec.ctx == nil {
		rec.ctx, rec.cancel = context.WithCancel(context.Background())
	}
	rec.lastAt = rec.StartTime
	r.mu.Lock()
	r.lastID++
	rec.id = r.lastID
	r.records[rec.ExecID] = rec
	if rec.vm != nil {
		r.byVM[rec.vm] = rec
	}
	r.mu.Unlock()
}

// unregister removes a record.  Always called via defer so it fires even on panic.
func (r *vmRegistry) unregister(execID string) {
	r.mu.Lock()
	if rec, ok := r.records[execID]; ok {
		delete(r.records, execID)
		delete(r.byVM, rec.vm)
	}
	r.mu.Unlock()
}

// remember keeps the run of a script that has just ended
func (r *vmRegistry) remember(rec *VMRecord, now time.Time) {
	info := toVMInfo(rec, now)
	info.Ended, info.Duration = now.UnixMilli(), now.Sub(rec.StartTime).Milliseconds()
	key := recentKey{rec.ScriptFile, rec.Username, rec.Kind}

	r.mu.Lock()
	defer r.mu.Unlock()
	if _, known := r.recent[key]; !known && len(r.recent) >= recentRuntimeMax {
		r.forgetRecent(now)
	}
	r.recent[key] = info
}

// forgetRecent makes room for one more run: it drops what is too old, and the
// oldest when that was not enough. The caller holds the lock.
func (r *vmRegistry) forgetRecent(now time.Time) {
	var oldest recentKey
	first := int64(0)
	for key, info := range r.recent {
		if now.UnixMilli()-info.Ended > recentRuntimeAge.Milliseconds() {
			delete(r.recent, key)
		} else if first == 0 || info.Ended < first {
			oldest, first = key, info.Ended
		}
	}
	if len(r.recent) >= recentRuntimeMax {
		delete(r.recent, oldest)
	}
}

// listRecent returns the last run of each script that ended in the last
// seconds, for the same people as list, oldest first
func (r *vmRegistry) listRecent(requesterUsername string, isAdmin bool, now time.Time) []VMInfo {
	r.mu.RLock()
	defer r.mu.RUnlock()
	result := []VMInfo{}
	for _, info := range r.recent {
		if (isAdmin || info.Username == requesterUsername) && now.UnixMilli()-info.Ended <= recentRuntimeAge.Milliseconds() {
			result = append(result, info)
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].ID < result[j].ID })
	return result
}

// get returns the record of a running VM
func (r *vmRegistry) get(execID string) (*VMRecord, bool) {
	if execID == "" {
		return nil, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	rec, ok := r.records[execID]
	return rec, ok
}

// ofVM returns the record a VM runs under, nil when it has none
func (r *vmRegistry) ofVM(vm *otto.Otto) *VMRecord {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.byVM[vm]
}

// list returns VMInfo for every VM visible to the requester, oldest first.
// Admins see all; regular users see only their own records.
func (r *vmRegistry) list(requesterUsername string, isAdmin bool) []VMInfo {
	r.mu.RLock()
	visible := make([]*VMRecord, 0, len(r.records))
	for _, rec := range r.records {
		if isAdmin || rec.Username == requesterUsername {
			visible = append(visible, rec)
		}
	}
	r.mu.RUnlock()

	now := time.Now()
	result := make([]VMInfo, 0, len(visible))
	for _, rec := range visible {
		result = append(result, toVMInfo(rec, now))
	}
	sort.Slice(result, func(i, j int) bool { return result[i].ID < result[j].ID })
	return result
}

// forceStop stops the VM with the given execID.
// Regular users may only stop their own VMs; admins may stop any.
func (r *vmRegistry) forceStop(execID, requesterUsername string, isAdmin bool) error {
	rec, ok := r.get(execID)
	if !ok {
		return errors.New("VM not found: " + execID)
	}
	if !isAdmin && rec.Username != requesterUsername {
		return errors.New("permission denied: you can only stop your own VMs")
	}
	rec.stop(errForceStop)
	logger.PrintAndLog("Agi", fmt.Sprintf("[AGI] VM %s (script: %s, user: %s) force-stopped by %s",
		execID, rec.ScriptFile, rec.Username, requesterUsername), nil)
	return nil
}

// enterVM registers a script about to run on the calling goroutine. The
// returned function must be deferred on the same goroutine.
func (g *Gateway) enterVM(vm *otto.Otto, execID, scriptFile, username, kind string) (*VMRecord, func()) {
	//One slot: a stop is left for the VM to find and never waits for it
	vm.Interrupt = make(chan func(), 1)
	rec := &VMRecord{
		ExecID:      execID,
		ScriptFile:  scriptFile,
		Username:    username,
		Kind:        kind,
		StartTime:   time.Now(),
		interruptCh: vm.Interrupt,
		vm:          vm,
	}
	runtime.LockOSThread()
	if thread, err := threadtime.Current(); err == nil {
		if base, err := thread.CPUTime(); err == nil {
			rec.thread, rec.base = thread, base
		} else {
			thread.Close()
		}
	}
	g.vmReg.register(rec)
	return rec, func() {
		g.vmReg.unregister(execID)
		g.vmReg.remember(rec, time.Now())
		rec.usage.Lock()
		if rec.thread != nil {
			rec.thread.Close()
			rec.thread = nil
		}
		rec.usage.Unlock()
		runtime.UnlockOSThread()
	}
}

// runningScript is the record of the script a VM runs, nil for scripts that
// are not registered (init.agi, tests)
func (g *Gateway) runningScript(vm *otto.Otto) *VMRecord {
	if g.vmReg == nil {
		return nil
	}
	return g.vmReg.ofVM(vm)
}

// scriptContext is cancelled when the script a VM runs is stopped. Scripts
// that cannot be stopped get one that never ends.
func (g *Gateway) scriptContext(vm *otto.Otto) context.Context {
	if rec := g.runningScript(vm); rec != nil {
		return rec.ctx
	}
	return context.Background()
}

// scriptSleep waits, or returns early when the script is stopped
func (g *Gateway) scriptSleep(vm *otto.Otto, d time.Duration) {
	if d <= 0 {
		return
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-g.scriptContext(vm).Done():
	}
}

// stoppableTransport ends the HTTP requests of a script when it is stopped
type stoppableTransport struct {
	base   http.RoundTripper
	script func() context.Context
}

func (t stoppableTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	script := t.script()
	if script.Done() == nil {
		return t.base.RoundTrip(req)
	}
	ctx, cancel := context.WithCancel(req.Context())
	release := context.AfterFunc(script, cancel)
	done := func() { release(); cancel() }
	resp, err := t.base.RoundTrip(req.WithContext(ctx))
	if err != nil {
		done()
		return nil, err
	}
	//The context must outlive the answer until its body has been read
	resp.Body = &stoppableBody{ReadCloser: resp.Body, done: done}
	return resp, nil
}

// stoppableBody releases the request's context once the answer is closed
type stoppableBody struct {
	io.ReadCloser
	done func()
}

func (b *stoppableBody) Close() error {
	defer b.done()
	return b.ReadCloser.Close()
}

// ListRuntimes returns the running scripts a user may see, oldest first
func (g *Gateway) ListRuntimes(username string, isAdmin bool) []VMInfo {
	return g.vmReg.list(username, isAdmin)
}

// RecentRuntimes returns the last run of each script that ended in the last
// few seconds and that a user may see, oldest first
func (g *Gateway) RecentRuntimes(username string, isAdmin bool) []VMInfo {
	return g.vmReg.listRecent(username, isAdmin, time.Now())
}

// StopRuntime force-stops a running script for a user
func (g *Gateway) StopRuntime(execID, username string, isAdmin bool) error {
	return g.vmReg.forceStop(execID, username, isAdmin)
}

// ── HTTP Handlers ──────────────────────────────────────────────────────────

// HandleListRuntimes returns the list of running VMs visible to the caller.
// GET /system/ajgi/runtime/list
func (g *Gateway) HandleListRuntimes(w http.ResponseWriter, r *http.Request) {
	thisuser, err := g.Option.UserHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		http.Error(w, "401 Unauthorized", http.StatusUnauthorized)
		return
	}

	infos := g.vmReg.list(thisuser.Username, thisuser.IsAdmin())
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(infos)
}

// HandleForceStopRuntime terminates a VM identified by the execid POST parameter.
// POST /system/ajgi/runtime/stop
func (g *Gateway) HandleForceStopRuntime(w http.ResponseWriter, r *http.Request) {
	thisuser, err := g.Option.UserHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		http.Error(w, "401 Unauthorized", http.StatusUnauthorized)
		return
	}

	execID, err := utils.PostPara(r, "execid")
	if err != nil {
		utils.SendErrorResponse(w, "missing execid parameter")
		return
	}

	if stopErr := g.vmReg.forceStop(execID, thisuser.Username, thisuser.IsAdmin()); stopErr != nil {
		utils.SendErrorResponse(w, stopErr.Error())
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(`{"ok":true}`))
}
