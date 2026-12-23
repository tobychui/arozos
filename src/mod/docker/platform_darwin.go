//go:build darwin

package docker

/*
	platform_darwin.go

	Finds the docker CLI and the engine on macOS, see engine.go for why the plain
	command is not enough here.
*/

import (
	"net"
	"os"
	"time"
)

// engineProbeTimeout caps the check for a running engine at startup. Docker
// Desktop accepts connections long before it answers them.
const engineProbeTimeout = 10 * time.Second

// hostRoot is where the lookups start, changed by tests
var hostRoot = "/"

// socketAnswers reports whether something listens on a unix socket. The file
// alone proves nothing: it stays behind when an engine crashes.
func socketAnswers(path string) bool {
	conn, err := net.DialTimeout("unix", path, 500*time.Millisecond)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

// thisHost describes the Mac ArozOS runs on
func thisHost() desktopHost {
	home, _ := hostHomeDir()
	return desktopHost{
		root:    hostRoot,
		home:    home,
		asRoot:  os.Geteuid() == 0,
		getenv:  os.Getenv,
		answers: socketAnswers,
	}
}

// lookupDockerCLI returns the path of the docker CLI
func lookupDockerCLI() (string, error) {
	if path := thisHost().find("docker"); path != "" {
		return path, nil
	}
	return "", ErrDockerNotInstalled
}

// dockerEnvironment is the environment docker CLI calls run with
func dockerEnvironment() []string {
	return thisHost().environment(os.Environ())
}

// lookupComposeBinary returns a compose binary the docker CLI does not know
func lookupComposeBinary() string {
	return thisHost().findCompose()
}

// engineMayStartLater reports whether an engine app is installed. It belongs
// to the desktop session, so it is often started after ArozOS.
func engineMayStartLater() bool {
	return len(thisHost().installedEngines()) > 0
}
