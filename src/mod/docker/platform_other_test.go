//go:build !darwin

package docker

import "testing"

// withoutDocker hides the docker CLI from the test
func withoutDocker(t *testing.T) {
	t.Helper()
	t.Setenv("PATH", t.TempDir())
}
