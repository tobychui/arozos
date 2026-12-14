package manager

import (
	"context"
	"errors"
	"io"
	"strings"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/mirror"
)

// ToolsDir is where "put the restore tool on this disk" copies the
// arozbackup command: inside the backup's own folder, which runs never
// touch, so someone who finds the disk without ArozOS has it at hand.
const ToolsDir = backup.MetaDir + "/tools"

// validToolName accepts plain file names only.
func validToolName(name string) bool {
	if name == "" || name == "." || name == ".." || len(name) > 255 {
		return false
	}
	return !strings.ContainsAny(name, "/\\\x00")
}

func (m *Manager) jobOf(id string) (Job, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[id]
	if !ok {
		return Job{}, ErrNoJob
	}
	return j, nil
}

// PutTool writes one file into the tools folder of a job's backup, as the
// job's owner. The backup must exist already.
func (m *Manager) PutTool(ctx context.Context, jobID, name string, r io.Reader, size int64) error {
	if !validToolName(name) {
		return errors.New("not a file name: " + name)
	}
	j, err := m.jobOf(jobID)
	if err != nil {
		return err
	}
	dst, err := m.host.Resolve(j.Owner, j.Target)
	if err != nil {
		return err
	}
	tree, err := adapter.OpenTarget(dst.Folder, dst.Access, dst.Quota)
	if err != nil {
		return err
	}
	defer tree.Close()
	if _, err := mirror.Open(ctx, tree); err != nil {
		return err
	}
	return tree.Put(ctx, ToolsDir+"/"+name, r, size)
}

// Tools lists the files in the tools folder of a job's backup; none when
// nothing was copied there.
func (m *Manager) Tools(ctx context.Context, jobID string) ([]backend.Info, error) {
	j, err := m.jobOf(jobID)
	if err != nil {
		return nil, err
	}
	dst, err := m.host.Resolve(j.Owner, j.Target)
	if err != nil {
		return nil, err
	}
	tree, err := adapter.OpenTargetReadOnly(dst.Folder, dst.Access)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	list, err := tree.ReadDir(ctx, ToolsDir)
	if errors.Is(err, backend.ErrNotExist) {
		return []backend.Info{}, nil
	}
	return list, err
}
