//go:build darwin

package docker

import "strings"

// daemonConfigPath returns the daemon settings file of the engine app in use:
// daemon.json of Docker Desktop, docker.json of OrbStack or colima.yaml of a
// Colima profile
func daemonConfigPath() string {
	host := thisHost()
	engine, _ := host.currentEngine()
	return host.daemonConfig(engine)
}

// daemonRestartCommand returns what the user can type to apply a change
func daemonRestartCommand() string {
	engine, err := thisHost().currentEngine()
	if err != nil {
		return ""
	}
	program, args, err := engine.command("restart")
	if err != nil {
		return ""
	}
	return strings.Join(append([]string{program}, args...), " ")
}
