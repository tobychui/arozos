package backendtest_test

import (
	"testing"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

// TestSuiteOnMemory runs the suite against the in-memory tree, so a change
// to the suite itself is checked here even without a disk.
func TestSuiteOnMemory(t *testing.T) {
	backendtest.RunTree(t, func(t *testing.T) backend.Tree {
		return memory.New(memory.Options{})
	})
}

func TestStoreSuiteOnMemory(t *testing.T) {
	backendtest.RunStore(t, func(t *testing.T) backend.Store {
		return memory.New(memory.Options{CaseInsensitive: true})
	})
}
