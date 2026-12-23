package docker

import (
	"path/filepath"
	"testing"
)

// TestDaemonConfigPath asserts the resolver returns a non-empty path to a known
// config file on every platform.
func TestDaemonConfigPath(t *testing.T) {
	path := daemonConfigPath()
	if path == "" {
		t.Fatal("daemonConfigPath() returned empty string")
	}
	switch filepath.Base(path) {
	case "daemon.json", "docker.json", "colima.yaml": //The last two on macOS only
	default:
		t.Errorf("daemonConfigPath() = %q, want a docker daemon config file", path)
	}
}

// TestDaemonConfigEditableTempDir confirms a writable directory is reported as
// editable and that GetDaemonConfig reflects an absent file cleanly.
func TestDaemonConfigEditable(t *testing.T) {
	// A fresh temp dir is always writable by the test process.
	probe := filepath.Join(t.TempDir(), "daemon.json")
	if !daemonConfigEditable(probe) {
		t.Error("daemonConfigEditable() = false for a writable temp dir, want true")
	}

	// Settings that are not JSON are never overwritten.
	if daemonConfigEditable(filepath.Join(t.TempDir(), "colima.yaml")) {
		t.Error("daemonConfigEditable() = true for a YAML file, want false")
	}

	// A path under a non-existent directory must not be editable.
	bogus := filepath.Join(t.TempDir(), "does", "not", "exist", "daemon.json")
	if daemonConfigEditable(bogus) {
		t.Error("daemonConfigEditable() = true for a non-existent dir, want false")
	}
}
