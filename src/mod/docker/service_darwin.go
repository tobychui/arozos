//go:build darwin

package docker

/*
	service_darwin.go

	Starts and stops the engine app on macOS (Docker Desktop, OrbStack or
	Colima) with its own command line tool. A start boots a virtual machine and
	can take minutes, so the action runs in the background and the status says
	what is going on.
*/

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

// serviceActionTimeout leaves room for the first start of Colima, which
// downloads its virtual machine
const serviceActionTimeout = 15 * time.Minute

// engineOutputDelay is how long to read on after the tool of an engine is
// done: the virtual machine it started keeps the output open
var engineOutputDelay = 5 * time.Second

const serviceNeedsUserMsg = "ArozOS runs as root, but the Docker engine belongs to a user on macOS. Start and stop it in that user's session."

// serviceJob is the action in progress and how the last one went
var serviceJob struct {
	sync.Mutex
	action    string
	lastError string
}

// dockerServiceStatus reports the engine app ArozOS uses
func dockerServiceStatus() ServiceStatus {
	st := ServiceStatus{}
	engine, err := thisHost().currentEngine()
	if err != nil {
		st.Message = err.Error()
		return st
	}
	st.Manager = engine.ID
	st.Engine = engine.Name()
	if os.Geteuid() == 0 {
		st.Message = serviceNeedsUserMsg
		st.MessageCode = "needs_user"
		return st
	}
	st.Available = true

	serviceJob.Lock()
	st.Busy = serviceJob.action
	st.LastError = serviceJob.lastError
	serviceJob.Unlock()

	st.State = "inactive"
	if _, err := runDockerTimeout(5*time.Second, "version", "--format", "{{.Server.Version}}"); err == nil {
		st.Active = true
		st.State = "active"
	}
	return st
}

// dockerServiceAction starts a whitelisted action in the background
func dockerServiceAction(action string) error {
	if os.Geteuid() == 0 {
		return errors.New(serviceNeedsUserMsg)
	}
	host := thisHost()
	engine, err := host.currentEngine()
	if err != nil {
		return err
	}
	program, args, err := engine.command(action)
	if err != nil {
		return err
	}
	path := host.find(program)
	if path == "" {
		return errors.New("the command \"" + program + "\" of " + engine.Name() + " was not found")
	}

	serviceJob.Lock()
	defer serviceJob.Unlock()
	if serviceJob.action != "" {
		return errors.New("another action is still in progress: " + serviceJob.action)
	}
	serviceJob.action = action
	serviceJob.lastError = ""

	go func() {
		err := runEngineCommand(path, args)
		if err != nil && engine.ID == engineDockerDesktop && strings.Contains(err.Error(), "docker desktop") {
			err = desktopWithoutCLI(host, action, err)
		}
		message := ""
		if err != nil {
			message = err.Error()
			logger.PrintAndLog("Docker", "Failed to "+action+" "+engine.Name(), err)
		}
		serviceJob.Lock()
		serviceJob.action = ""
		serviceJob.lastError = message
		serviceJob.Unlock()
	}()
	return nil
}

// runEngineCommand runs the tool of an engine app
func runEngineCommand(path string, args []string) error {
	ctx, cancel := context.WithTimeout(context.Background(), serviceActionTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Env = dockerEnvironment()
	cmd.WaitDelay = engineOutputDelay
	_, err := runCommand(cmd)
	return err
}

// desktopWithoutCLI handles a docker CLI that has no "desktop" command, because
// Docker Desktop is too old or never ran: it can only be opened as an app
func desktopWithoutCLI(host desktopHost, action string, cause error) error {
	if action != "start" {
		return errors.New("this version of Docker Desktop has no command line control, update it or use its menu: " + cause.Error())
	}
	for _, folder := range []string{host.root, host.home} {
		app := filepath.Join(folder, "Applications", "Docker.app")
		if isFolder(app) {
			return runEngineCommand(filepath.Join(host.root, "usr", "bin", "open"), []string{"-g", app})
		}
	}
	return cause
}
