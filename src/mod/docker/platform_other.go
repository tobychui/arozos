//go:build !darwin

package docker

import (
	"os/exec"
	"time"
)

// engineProbeTimeout is off: the engine is a service of the host that either
// answers or refuses the connection
const engineProbeTimeout time.Duration = 0

// lookupDockerCLI returns the path of the docker CLI on PATH
func lookupDockerCLI() (string, error) {
	path, err := exec.LookPath("docker")
	if err != nil {
		return "", ErrDockerNotInstalled
	}
	return path, nil
}

// dockerEnvironment returns nil, which runs docker with ArozOS's environment
func dockerEnvironment() []string {
	return nil
}

// lookupComposeBinary finds nothing: compose is a plugin of the docker CLI
func lookupComposeBinary() string {
	return ""
}

// engineMayStartLater is false: the engine is started before ArozOS
func engineMayStartLater() bool {
	return false
}
