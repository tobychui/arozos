package docker

/*
	manager.go

	Core DockerManager type and its constructor. Mirrors the constructor-error
	pattern used by mod/disk/raid (NewRaidManager): NewDockerManager returns a
	non-nil error whenever Docker is not actually usable on this host (CLI
	missing or daemon unreachable, unless its engine app can still be started), so the caller in src/docker.go can leave the
	package-level dockerManager nil and skip registering any endpoints/UI — the
	exact same shape as `if raidManager != nil { ... }`.

	Everything in this package shells out to the locally installed `docker` CLI
	rather than importing the Docker Engine SDK, matching how the project already
	wraps lsblk / smartctl / mdadm.
*/

import (
	"encoding/json"
	"net/http"
	"os"

	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/utils"
)

type Options struct {
	Logger       *logger.Logger //System logger (kept for API symmetry with other managers)
	StackBaseDir string         //Base directory for compose stack storage, e.g. "./system/docker/stacks"

	//StackDeleted is called after a stack was deleted, from wherever that was
	StackDeleted func(name string)
}

type DockerManager struct {
	Options          *Options
	composeAvailable bool   //Whether `docker compose` v2 plugin is usable
	composeVersion   string //Compose plugin version string, empty if unavailable
	composeBinary    string //Compose binary to run, empty when it is a plugin of the docker CLI
	serverVersion    string //Cached docker engine version from construction-time detection, empty if it was not running
}

// NewDockerManager probes the host for a usable Docker installation and returns
// a manager only when the CLI is present AND the daemon is reachable. A non-nil
// error means Docker management should stay disabled on this host.
//
// On macOS the engine is an app that may be started after ArozOS, also by
// ArozOS, so an installed app is enough there.
func NewDockerManager(options Options) (*DockerManager, error) {
	if err := detectDockerCLI(); err != nil {
		return nil, err
	}

	serverVersion, err := detectDockerEngine()
	if err != nil && !engineMayStartLater() {
		return nil, err
	}

	//Compose detection is non-fatal: the engine is still usable for plain
	//container/image management even when the compose plugin is missing.
	composeVersion, composeBinary, composeErr := detectCompose()

	manager := &DockerManager{
		Options:          &options,
		composeAvailable: composeErr == nil,
		composeVersion:   composeVersion,
		composeBinary:    composeBinary,
		serverVersion:    serverVersion,
	}

	if options.StackBaseDir != "" {
		os.MkdirAll(options.StackBaseDir, 0755)
	}

	return manager, nil
}

// ComposeAvailable reports whether the docker compose v2 plugin was detected.
func (d *DockerManager) ComposeAvailable() bool {
	return d.composeAvailable
}

// EngineRunning reports whether the engine answered when ArozOS started
func (d *DockerManager) EngineRunning() bool {
	return d.serverVersion != ""
}

// engineAnswers asks the engine now
func (d *DockerManager) engineAnswers() bool {
	return d.GetEngineStatus().Available
}

// GetEngineStatus returns the current engine capability summary. A fresh
// `docker version` call tells whether the daemon answers and adds its API
// version / OS / arch; the version found at construction time is the fallback.
func (d *DockerManager) GetEngineStatus() EngineStatus {
	status := EngineStatus{
		ServerVersion:    d.serverVersion,
		ComposeAvailable: d.composeAvailable,
		ComposeVersion:   d.composeVersion,
	}

	out, err := runDockerTimeout(statusTimeout, "version", "--format", "{{json .}}")
	if err == nil {
		status.Available = true
		if parsed, perr := parseDockerVersionJSON(out); perr == nil {
			if parsed.Server.Version != "" {
				status.ServerVersion = parsed.Server.Version
			}
			status.APIVersion = parsed.Server.APIVersion
			status.OS = parsed.Server.Os
			status.Arch = parsed.Server.Arch
		}
	}

	return status
}

// HandleEngineStatus serves the engine status as JSON (admin-only endpoint,
// registered in src/docker.go).
func (d *DockerManager) HandleEngineStatus(w http.ResponseWriter, r *http.Request) {
	status := d.GetEngineStatus()
	js, _ := json.Marshal(status)
	utils.SendJSONResponse(w, string(js))
}

// parseDockerVersionJSON unmarshals `docker version --format "{{json .}}"`
// output. Factored out as a pure function so it is unit-testable without a
// running docker daemon.
func parseDockerVersionJSON(out []byte) (dockerVersionOutput, error) {
	var parsed dockerVersionOutput
	err := json.Unmarshal(out, &parsed)
	return parsed, err
}
