package docker

/*
	engine.go

	The Docker engines of macOS. There is no dockerd on macOS: the engine runs
	in a Linux virtual machine owned by an app of the logged in user. Known here
	are Docker Desktop, OrbStack and Colima, plus the socket of Rancher Desktop.

	A plain `docker` call only works in the user's own shell. ArozOS started by
	launchd has a PATH without Homebrew and the app bundles, and the docker CLI
	falls back to /var/run/docker.sock, which those apps only create when asked
	to. So ArozOS looks for the CLI, its helpers and the socket itself, but only
	where the user's own settings (DOCKER_HOST, DOCKER_CONTEXT, the current
	docker context) do not already decide.

	This file holds the lookups without calling macOS, so they are tested on
	every platform. platform_darwin.go and service_darwin.go use them.
*/

import (
	"encoding/json"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strings"
)

// The engine apps ArozOS can start and stop, as reported in ServiceStatus.Manager
const (
	engineDockerDesktop = "docker-desktop"
	engineOrbStack      = "orbstack"
	engineColima        = "colima"
)

const colimaDefaultProfile = "default"

// desktopEngine is one engine app, for Colima one of its profiles
type desktopEngine struct {
	ID      string
	Profile string //Colima only
}

// Name is the product name shown to the user
func (e desktopEngine) Name() string {
	switch e.ID {
	case engineDockerDesktop:
		return "Docker Desktop"
	case engineOrbStack:
		return "OrbStack"
	case engineColima:
		if e.Profile != "" && e.Profile != colimaDefaultProfile {
			return "Colima (" + e.Profile + ")"
		}
		return "Colima"
	}
	return e.ID
}

// command returns the program and arguments that start, stop or restart the engine
func (e desktopEngine) command(action string) (string, []string, error) {
	if action != "start" && action != "stop" && action != "restart" {
		return "", nil, errors.New("starting " + e.Name() + " at login is set in " + e.Name() + " itself")
	}
	switch e.ID {
	case engineDockerDesktop:
		return "docker", []string{"desktop", action}, nil
	case engineOrbStack:
		if action == "restart" {
			//Leaves the Linux machines of OrbStack running
			return "orb", []string{"restart", "docker"}, nil
		}
		return "orb", []string{action}, nil
	case engineColima:
		return "colima", []string{action, "--profile", e.Profile}, nil
	}
	return "", nil, errors.New("unknown docker engine: " + e.ID)
}

// desktopHost is what the lookups need to know about the Mac they run on
type desktopHost struct {
	root    string                 //"/", another folder in tests
	home    string                 //Home folder of the user ArozOS runs as
	asRoot  bool                   //ArozOS runs as root
	getenv  func(string) string    //os.Getenv
	answers func(sock string) bool //Whether something listens on a unix socket
}

// hostHomeDir is the home folder of the current user, also where the
// environment does not name one, like in a launchd or systemd service
func hostHomeDir() (string, error) {
	home, err := os.UserHomeDir()
	if err == nil {
		return home, nil
	}
	if u, uerr := user.Current(); uerr == nil && filepath.IsAbs(u.HomeDir) {
		return u.HomeDir, nil
	}
	return "", err
}

// binDirs lists where the docker CLI, its credential helpers and the tools of
// the engine apps are installed
func (h desktopHost) binDirs() []string {
	dirs := []string{}
	if !h.asRoot && h.home != "" {
		//Never run what a user can replace in their home folder as root
		dirs = append(dirs,
			filepath.Join(h.home, ".docker", "bin"),
			filepath.Join(h.home, ".orbstack", "bin"),
		)
	}
	return append(dirs,
		filepath.Join(h.root, "opt", "homebrew", "bin"),
		filepath.Join(h.root, "usr", "local", "bin"),
		filepath.Join(h.root, "opt", "local", "bin"), //MacPorts
		filepath.Join(h.root, "Applications", "Docker.app", "Contents", "Resources", "bin"),
		filepath.Join(h.root, "Applications", "OrbStack.app", "Contents", "MacOS", "xbin"),
		filepath.Join(h.root, "Applications", "OrbStack.app", "Contents", "MacOS", "bin"),
	)
}

// searchPath is PATH followed by the folders of binDirs it does not name
func (h desktopHost) searchPath() string {
	dirs := []string{}
	seen := map[string]bool{}
	for _, dir := range append(filepath.SplitList(h.getenv("PATH")), h.binDirs()...) {
		if dir == "" || seen[dir] {
			continue
		}
		seen[dir] = true
		dirs = append(dirs, dir)
	}
	return strings.Join(dirs, string(filepath.ListSeparator))
}

// find returns the path of a program on searchPath, "" when there is none
func (h desktopHost) find(program string) string {
	for _, dir := range filepath.SplitList(h.searchPath()) {
		if !filepath.IsAbs(dir) {
			continue
		}
		path := filepath.Join(dir, program)
		if isExecutable(path) {
			return path
		}
	}
	return ""
}

// findCompose returns a compose v2 binary installed where the docker CLI does
// not look for plugins, like the one of Homebrew on Apple Silicon
func (h desktopHost) findCompose() string {
	for _, prefix := range []string{
		filepath.Join(h.root, "opt", "homebrew"),
		filepath.Join(h.root, "usr", "local"),
		filepath.Join(h.root, "opt", "local"),
	} {
		path := filepath.Join(prefix, "lib", "docker", "cli-plugins", "docker-compose")
		if isExecutable(path) {
			return path
		}
	}
	return ""
}

func isExecutable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode().Perm()&0111 != 0
}

// colimaHome is the folder of the Colima profiles, by Colima's own rules
func (h desktopHost) colimaHome() string {
	if dir := h.getenv("COLIMA_HOME"); dir != "" {
		return dir
	}
	legacy := filepath.Join(h.home, ".colima")
	if isFolder(legacy) {
		return legacy
	}
	if xdg := h.getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "colima")
	}
	if dir := filepath.Join(h.home, ".config", "colima"); isFolder(dir) {
		return dir
	}
	return legacy
}

func isFolder(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// colimaProfile is the profile Colima uses when none is named
func (h desktopHost) colimaProfile() string {
	if profile := strings.TrimPrefix(h.getenv("COLIMA_PROFILE"), "colima-"); profile != "" && profile != "colima" {
		return profile
	}
	return colimaDefaultProfile
}

// defaultSocket is where the docker CLI connects to when nothing is configured
func (h desktopHost) defaultSocket() string {
	return filepath.Join(h.root, "var", "run", "docker.sock")
}

// engineSocket is a socket an engine app listens on. Engine is empty for
// engines ArozOS can use but not control.
type engineSocket struct {
	Path   string
	Engine desktopEngine
}

// sockets lists the sockets of the known engine apps, best choice first
func (h desktopHost) sockets() []engineSocket {
	results := []engineSocket{
		{filepath.Join(h.home, ".docker", "run", "docker.sock"), desktopEngine{ID: engineDockerDesktop}},
		{filepath.Join(h.home, ".orbstack", "run", "docker.sock"), desktopEngine{ID: engineOrbStack}},
	}
	colima := h.colimaHome()
	profiles := []string{h.colimaProfile()}
	found, _ := filepath.Glob(filepath.Join(colima, "*", "docker.sock"))
	for _, path := range found {
		if profile := filepath.Base(filepath.Dir(path)); profile != profiles[0] {
			profiles = append(profiles, profile)
		}
	}
	for _, profile := range profiles {
		results = append(results, engineSocket{
			filepath.Join(colima, profile, "docker.sock"),
			desktopEngine{ID: engineColima, Profile: profile},
		})
	}
	return append(results, engineSocket{Path: filepath.Join(h.home, ".rd", "docker.sock")}) //Rancher Desktop
}

// dockerContext is the docker context the user picked, "" for the default one
func (h desktopHost) dockerContext() string {
	name := h.getenv("DOCKER_CONTEXT")
	if name == "" {
		dir := h.getenv("DOCKER_CONFIG")
		if dir == "" {
			dir = filepath.Join(h.home, ".docker")
		}
		var config struct {
			CurrentContext string `json:"currentContext"`
		}
		if data, err := os.ReadFile(filepath.Join(dir, "config.json")); err == nil && json.Unmarshal(data, &config) == nil {
			name = config.CurrentContext
		}
	}
	if name == "default" {
		return ""
	}
	return name
}

// dockerHost returns the DOCKER_HOST the docker CLI needs to reach the engine,
// or "" when it finds the engine by itself or none is running
func (h desktopHost) dockerHost() string {
	if h.getenv("DOCKER_HOST") != "" || h.dockerContext() != "" || h.answers(h.defaultSocket()) {
		return ""
	}
	for _, sock := range h.sockets() {
		if h.answers(sock.Path) {
			return "unix://" + sock.Path
		}
	}
	return ""
}

// environment is the environment of a docker CLI call, made from environ
func (h desktopHost) environment(environ []string) []string {
	//The last value of a name wins
	env := append(append([]string{}, environ...), "PATH="+h.searchPath())
	if h.getenv("HOME") == "" && h.home != "" {
		env = append(env, "HOME="+h.home)
	}
	if host := h.dockerHost(); host != "" {
		env = append(env, "DOCKER_HOST="+host)
	}
	return env
}

// installedEngines lists the engine apps found on this Mac, best choice first
func (h desktopHost) installedEngines() []desktopEngine {
	results := []desktopEngine{}
	hasApp := func(name string) bool {
		return isFolder(filepath.Join(h.root, "Applications", name)) ||
			(h.home != "" && isFolder(filepath.Join(h.home, "Applications", name)))
	}
	if hasApp("Docker.app") {
		results = append(results, desktopEngine{ID: engineDockerDesktop})
	}
	if hasApp("OrbStack.app") || h.find("orb") != "" {
		results = append(results, desktopEngine{ID: engineOrbStack})
	}
	if h.find("colima") != "" {
		results = append(results, desktopEngine{ID: engineColima, Profile: h.colimaProfile()})
	}
	return results
}

// engineOfContext returns the engine app that made a docker context
func engineOfContext(name string) (desktopEngine, bool) {
	switch {
	case strings.HasPrefix(name, "desktop-"): //desktop-linux
		return desktopEngine{ID: engineDockerDesktop}, true
	case name == "orbstack":
		return desktopEngine{ID: engineOrbStack}, true
	case name == "colima":
		return desktopEngine{ID: engineColima, Profile: colimaDefaultProfile}, true
	case strings.HasPrefix(name, "colima-"):
		return desktopEngine{ID: engineColima, Profile: strings.TrimPrefix(name, "colima-")}, true
	}
	return desktopEngine{}, false
}

// engineOfSocket returns the engine app that listens on a socket, following
// links like /var/run/docker.sock
func (h desktopHost) engineOfSocket(path string) (desktopEngine, bool) {
	target := resolveLinks(path)
	for _, sock := range h.sockets() {
		if sock.Engine.ID != "" && (sock.Path == path || resolveLinks(sock.Path) == target) {
			return sock.Engine, true
		}
	}
	return desktopEngine{}, false
}

// resolveLinks follows symbolic links, also to a file that is gone, like the
// socket of a stopped engine
func resolveLinks(path string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return resolved
	}
	if target, err := os.Readlink(path); err == nil && filepath.IsAbs(target) {
		return target
	}
	return path
}

// currentEngine returns the engine app ArozOS talks to, or would talk to once
// it is started. When that is not an app it knows, the error says what is.
func (h desktopHost) currentEngine() (desktopEngine, error) {
	if host := h.getenv("DOCKER_HOST"); host != "" {
		if path, isSocket := strings.CutPrefix(host, "unix://"); isSocket {
			if engine, ok := h.engineOfSocket(path); ok {
				return engine, nil
			}
		}
		return desktopEngine{}, errors.New("ArozOS uses the Docker engine at " + host + " (DOCKER_HOST), which it cannot control")
	}
	if name := h.dockerContext(); name != "" {
		if engine, ok := engineOfContext(name); ok {
			return engine, nil
		}
		return desktopEngine{}, errors.New("ArozOS uses the Docker context \"" + name + "\", which it cannot control")
	}
	if h.answers(h.defaultSocket()) {
		if engine, ok := h.engineOfSocket(h.defaultSocket()); ok {
			return engine, nil
		}
		return desktopEngine{}, errors.New("ArozOS does not know the app behind " + h.defaultSocket() + ", so it cannot control it")
	}
	if host := h.dockerHost(); host != "" {
		if engine, ok := h.engineOfSocket(strings.TrimPrefix(host, "unix://")); ok {
			return engine, nil
		}
		return desktopEngine{}, errors.New("ArozOS uses the Docker engine at " + host + ", which it cannot control")
	}
	//Nothing runs. A link left behind names the engine that ran last.
	if engine, ok := h.engineOfSocket(h.defaultSocket()); ok {
		return engine, nil
	}
	if installed := h.installedEngines(); len(installed) > 0 {
		return installed[0], nil
	}
	return desktopEngine{}, errors.New("no Docker engine was found: install Docker Desktop, OrbStack or Colima")
}

// daemonConfig returns the file with the settings of the docker daemon
func (h desktopHost) daemonConfig(engine desktopEngine) string {
	switch engine.ID {
	case engineOrbStack:
		return filepath.Join(h.home, ".orbstack", "config", "docker.json")
	case engineColima:
		return filepath.Join(h.colimaHome(), engine.Profile, "colima.yaml")
	}
	return filepath.Join(h.home, ".docker", "daemon.json")
}
