package runner

import (
	"context"
	"io/fs"

	"imuslab.com/arozos/mod/backup/backend"
)

// Modes sets the permission bits of files a run writes. Bits that cannot be
// set cost only themselves: the file is there, and one warning a run is
// enough.
type Modes struct {
	to     backend.ModeSetter
	rep    *Reporter
	warned bool
}

// NewModes returns the Modes of a target. It does nothing on one that keeps
// no permission bits.
func NewModes(t backend.Tree, rep *Reporter) *Modes {
	return &Modes{to: backend.Modes(t), rep: rep}
}

// Active reports whether the target keeps permission bits.
func (m *Modes) Active() bool { return m.to != nil }

// Set gives name these bits, as perms.ForCopy returned them, and reports
// whether it did. 0 stands for bits that are not known and sets nothing.
func (m *Modes) Set(ctx context.Context, name string, mode fs.FileMode) bool {
	if m.to == nil || mode == 0 {
		return false
	}
	err := m.to.SetMode(ctx, name, mode)
	if err != nil && !m.warned && ctx.Err() == nil {
		m.warned = true
		m.rep.Warning(name, "the permissions could not be set, here and maybe for other files: "+err.Error())
	}
	return err == nil
}
