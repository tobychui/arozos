//go:build !linux && !darwin

package docker

/*
	service_other.go

	Docker daemon service control is implemented for Linux/systemd hosts and the
	engine apps of macOS. On other platforms (Windows, typically Docker Desktop)
	the daemon is managed by that platform's own tooling, so these return a clear
	unsupported state rather than attempting anything.
*/

import "errors"

const serviceUnsupportedMsg = "Docker daemon service control is only available on Linux (systemd) and macOS hosts"

func dockerServiceStatus() ServiceStatus {
	return ServiceStatus{Message: serviceUnsupportedMsg}
}

func dockerServiceAction(action string) error {
	return errors.New(serviceUnsupportedMsg)
}
