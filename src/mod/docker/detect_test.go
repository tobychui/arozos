package docker

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// dockerCLIAvailable reports whether the docker binary is found in the test
// environment. CI hosts generally do not have docker installed, so any test
// that needs the daemon must skip when this is false (same guard convention as
// mod/disk/diskmg's tests).
func dockerCLIAvailable() bool {
	return detectDockerCLI() == nil
}

// TestDetectDockerCLI checks that a docker binary on PATH is found
func TestDetectDockerCLI(t *testing.T) {
	name := "docker"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, name), nil, 0755); err != nil {
		t.Fatalf("write the fake docker: %v", err)
	}
	t.Setenv("PATH", dir)
	if err := detectDockerCLI(); err != nil {
		t.Errorf("detectDockerCLI() returned error with docker on PATH: %v", err)
	}
}

// TestDetectErrorsAreTyped checks that a host without docker and an
// unreachable daemon give the errors callers tell apart with errors.Is.
func TestDetectErrorsAreTyped(t *testing.T) {
	t.Run("no docker on this host", func(t *testing.T) {
		withoutDocker(t)
		if err := detectDockerCLI(); !errors.Is(err, ErrDockerNotInstalled) {
			t.Errorf("detectDockerCLI() = %v, want ErrDockerNotInstalled", err)
		}
		if _, err := NewDockerManager(Options{}); !errors.Is(err, ErrDockerNotInstalled) {
			t.Errorf("NewDockerManager() = %v, want ErrDockerNotInstalled", err)
		}
	})
	t.Run("daemon not answering", func(t *testing.T) {
		//Port 1 refuses at once; without docker the exec itself fails
		t.Setenv("DOCKER_HOST", "tcp://127.0.0.1:1")
		if _, err := detectDockerEngine(); !errors.Is(err, ErrDaemonUnreachable) {
			t.Errorf("detectDockerEngine() = %v, want ErrDaemonUnreachable", err)
		}
	})
}

// TestDetectDockerEngine only asserts the contract when docker is present, since
// the daemon may or may not be running on the host. When docker is absent it
// must return an error (the runDocker exec itself fails).
func TestDetectDockerEngine(t *testing.T) {
	if !dockerCLIAvailable() {
		_, err := detectDockerEngine()
		if err == nil {
			t.Error("detectDockerEngine() returned nil with docker absent, want error")
		}
		return
	}

	version, err := detectDockerEngine()
	if err != nil {
		// Daemon present-but-unreachable is a legitimate host state, not a test
		// failure — just confirm the error path returns an empty version.
		if version != "" {
			t.Errorf("detectDockerEngine() error path returned version %q, want empty", version)
		}
		t.Skipf("docker daemon not reachable on this host: %v", err)
	}

	if version == "" {
		t.Error("detectDockerEngine() succeeded but returned an empty server version")
	}
}
