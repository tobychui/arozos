package docker

/*
	detect.go

	Host capability detection. Three independent checks:

	  1. detectDockerCLI    — is the `docker` binary on PATH at all
	  2. detectDockerEngine — is the daemon actually reachable (the real gate;
	                          the binary can exist while the daemon is stopped or
	                          the current user lacks socket permission)
	  3. detectCompose — is compose v2 usable, as a plugin of the docker CLI or as
	                     a binary the CLI does not find (independent + non-fatal)

	Only the docker CLI talking to a local daemon is supported. The standalone
	legacy `docker-compose` (v1, the Python binary) is intentionally never probed
	or used as a fallback.
*/

import (
	"errors"
	"fmt"
	"strings"
)

// The errors NewDockerManager wraps, so callers can tell a host without
// Docker from one whose daemon is stopped or refuses this user.
var (
	ErrDockerNotInstalled = errors.New("docker CLI not found on this host")
	ErrDaemonUnreachable  = errors.New("docker daemon not reachable")
)

// detectDockerCLI checks whether the docker client binary can be found.
func detectDockerCLI() error {
	_, err := lookupDockerCLI()
	return err
}

// detectDockerEngine confirms the daemon is reachable by asking it for its
// server version. `docker info` (unlike `docker version` alone) returns a
// non-zero exit when the daemon socket can't be reached, which is exactly the
// "installed but not usable" case we must catch. Returns the server version on
// success.
func detectDockerEngine() (string, error) {
	out, err := runDockerTimeout(engineProbeTimeout, "info", "--format", "{{json .ServerVersion}}")
	if err != nil {
		return "", fmt.Errorf("%w: %s", ErrDaemonUnreachable, err.Error())
	}

	version := strings.TrimSpace(string(out))
	version = strings.Trim(version, "\"")
	if version == "" || version == "null" {
		return "", fmt.Errorf("%w: empty server version", ErrDaemonUnreachable)
	}
	return version, nil
}

// detectCompose reports the compose v2 version and the binary to run, or an
// error when there is no compose. The binary is empty for the plugin of the
// docker CLI. `docker compose version --short` prints just the version number
// (e.g. "2.20.2").
func detectCompose() (version string, binary string, err error) {
	if out, err := runDocker("compose", "version", "--short"); err == nil {
		return strings.TrimSpace(string(out)), "", nil
	}
	if binary := lookupComposeBinary(); binary != "" {
		standalone := &DockerManager{composeBinary: binary}
		if out, err := standalone.runCompose("version", "--short"); err == nil {
			return strings.TrimSpace(string(out)), binary, nil
		}
	}
	return "", "", errors.New("docker compose v2 plugin not available")
}
