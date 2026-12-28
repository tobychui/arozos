package agi

import (
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/info/logger"
)

/*
	Error handling for AGI scripts

	A failing AGI function logs what went wrong and throws a catchable Error
	into the script (RaiseError). An error the script does not catch ends it,
	and the PHP-like error page below shows it to the user.
*/

// Names of the errors AGI functions throw, read in a script as e.name
const (
	errNameAGI          = "AGIError" //core functions (database, users, includes, ...)
	errNamePermission   = "PermissionDenied"
	errNameFileLib      = "FileLibError"
	errNameImageLib     = "ImageLibError"
	errNameZipLib       = "ZipLibError"
	errNameHTTP         = "HTTPError"
	errNameAppdata      = "AppdataError"
	errNameShare        = "ShareError"
	errNameSQLite       = "SQLiteError"
	errNameOffice       = "OfficeError"
	errNameSharedSpace  = "SharedSpaceError"
	errNameMeetRoom     = "MeetRoomError"
	errNameNotification = "NotificationError"
	errNameGit          = "GitError"
	errNameFFmpeg       = "FFmpegError"
	errNameWebSocket    = "WebSocketError"
	errNameScheduler    = "SchedulerError"
	errNameAudio        = "AudioError"
	errNameOCR          = "OCRError"
	errNameDownloader   = "DownloaderError"
	errNameBackup       = "BackupError"
	errNameMCP          = "MCPError"
)

// RaiseError logs err with the script, line and user it came from, then throws
// it into the script as an Error named errName, which the script can catch.
// It never returns: the otto.Value result only lets a native function end with
// `return g.RaiseError(...)`.
//
// Call it only from a native function the script called, on the goroutine
// running the VM. Otto turns the panic into a script exception there; anywhere
// else (another goroutine, a callback after the script ended) it would crash
// the server.
func (g *Gateway) RaiseError(vm *otto.Otto, errName string, err error) otto.Value {
	if err == nil {
		err = errors.New("unknown error")
	}
	panic(g.scriptError(vm, errName, err.Error()))
}

// scriptError logs an error like RaiseError and returns it as the value to
// panic with, for code that throws with panic(...) itself
func (g *Gateway) scriptError(vm *otto.Otto, errName string, msg string) otto.Value {
	g.logScriptError(vm, errName, msg)
	return vm.MakeCustomError(errName, msg)
}

// RaiseErrorf is RaiseError with a formatted message
func (g *Gateway) RaiseErrorf(vm *otto.Otto, errName string, format string, a ...interface{}) otto.Value {
	return g.RaiseError(vm, errName, fmt.Errorf(format, a...))
}

// raisePermissionDenied throws the PermissionDenied error of a path the user may not use
func (g *Gateway) raisePermissionDenied(vm *otto.Otto, vpath string) otto.Value {
	return g.RaiseError(vm, errNamePermission, errors.New("Path access denied: "+vpath))
}

// logScriptError writes one log line naming the error, where the script raised
// it and who ran the script
func (g *Gateway) logScriptError(vm *otto.Otto, errName string, msg string) {
	script, username := g.scriptOwner(vm)
	location := script
	if location == "" {
		location = "<script>"
	}
	if ctx := vm.ContextSkip(1, true); ctx.Line > 0 {
		location += ":" + strconv.Itoa(ctx.Line) + ":" + strconv.Itoa(ctx.Column)
	}
	if username == "" {
		username = "system"
	}
	logger.PrintAndLog("Agi", "[AGI] "+errName+" in "+location+" (user: "+username+"): "+msg, nil)
}

// scriptOwner returns the script file and user a VM runs, from the VM registry
// when the VM is registered there and from the VM's own globals otherwise (init
// scripts, jobs and tests are not registered)
func (g *Gateway) scriptOwner(vm *otto.Otto) (string, string) {
	globalString := func(name string) string {
		val, err := vm.Get(name)
		if err != nil || !val.IsString() {
			return ""
		}
		s, _ := val.ToString()
		return s
	}
	if g.vmReg != nil {
		if rec, ok := g.vmReg.get(globalString("EXECUTION_ID")); ok {
			return rec.ScriptFile, rec.Username
		}
	}
	return globalString("__FILE__"), globalString("USERNAME")
}

func (g *Gateway) RenderErrorTemplate(w http.ResponseWriter, errmsg string, scriptpath string) {
	templateFile, err := os.ReadFile("system/agi/error.html")
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}

	// Define a template
	tmpl, err := template.New("errorTemplate").Parse(string(templateFile))
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}

	// Define data to be used in the template
	data := map[string]interface{}{
		"error_msg":       errmsg,
		"script_filepath": scriptpath,
		"timestamp":       strconv.Itoa(int(time.Now().Unix())),
		"major_version":   g.Option.BuildVersion,
		"minor_version":   g.Option.InternalVersion,
		"agi_version":     AgiVersion,
	}

	// Set status before writing the body so the header is actually sent as 500
	w.WriteHeader(http.StatusInternalServerError)

	// Execute the template
	err = tmpl.Execute(w, data)
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}
}
