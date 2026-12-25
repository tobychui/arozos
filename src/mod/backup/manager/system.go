package manager

import (
	"errors"
	"fmt"

	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/source"
)

// SystemSource is the source path of a job that backs up the server's own
// settings and accounts instead of a folder. Only administrators may use
// it; ArozOS checks that every time the source is opened.
const SystemSource = "system:/"

// SystemStater is a Host that can back up its own state.
type SystemStater interface {
	// SystemState opens the server's settings and accounts as a source,
	// with consistent copies of the databases in use, for owner. It fails
	// when owner is not an administrator.
	SystemState(owner string) (source.Source, error)
}

// IsSystemSource reports whether a job backs up the server's own state.
func (j Job) IsSystemSource() bool { return j.Source == SystemSource }

// openSource opens what a job backs up, as its owner.
func (m *Manager) openSource(j Job) (source.Source, error) {
	if j.IsSystemSource() {
		ss, ok := m.host.(SystemStater)
		if !ok {
			return nil, errors.New("this server cannot back up its own settings")
		}
		s, err := ss.SystemState(j.Owner)
		if err != nil {
			return nil, fmt.Errorf("the server's settings cannot be read: %w", err)
		}
		return s, nil
	}
	src, err := m.resolveSource(j)
	if err != nil {
		return nil, err
	}
	s, err := adapter.OpenSource(src.Folder, src.Access)
	if err != nil {
		return nil, fmt.Errorf("the folder to back up cannot be read: %w", err)
	}
	return s, nil
}
