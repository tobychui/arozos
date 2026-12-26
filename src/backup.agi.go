package main

import (
	"context"
	"errors"
	"time"

	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/user"
)

/*
	Backup Center for the AGI backup library (requirelib("backup")).

	Every call acts as the user running the script, like the web app: their
	own backups, and everyone's for an administrator who asks.
*/

type backupAGI struct{}

// backupStatus sums up a user's backups for backup.status().
type backupStatus struct {
	Jobs    int `json:"jobs"`
	OK      int `json:"ok"`
	Warning int `json:"warning"`
	Error   int `json:"failing"`
	Paused  int `json:"paused"`
	Never   int `json:"never"` // made but not run yet
	Running int `json:"running"`
	Waiting int `json:"waiting"` // runs waiting for the user to decide
}

func (backupAGI) user(username string) (*user.User, error) {
	if backupManager == nil || moduleHandler.IsModuleDisabled(backupModuleName) {
		return nil, errors.New("the Backup Center is not running")
	}
	u, err := userHandler.GetUserInfoFromUsername(username)
	if err != nil {
		return nil, errors.New("unknown user")
	}
	return u, nil
}

func (b backupAGI) job(username, id string) (*user.User, backupmgr.JobView, error) {
	u, err := b.user(username)
	if err != nil {
		return nil, backupmgr.JobView{}, err
	}
	v, ok := backupJobFor(u, id)
	if !ok {
		return nil, backupmgr.JobView{}, backupmgr.ErrNoJob
	}
	return u, v, nil
}

func (b backupAGI) Jobs(username string, all bool) (interface{}, error) {
	u, err := b.user(username)
	if err != nil {
		return nil, err
	}
	everyone := all && u.IsAdmin()
	return backupManager.Jobs(func(j backupmgr.Job) bool { return everyone || j.Owner == u.Username }), nil
}

func (b backupAGI) Job(username, id string) (interface{}, error) {
	_, v, err := b.job(username, id)
	if err != nil {
		return nil, err
	}
	return v, nil
}

func (b backupAGI) Start(username, id, task string) error {
	_, v, err := b.job(username, id)
	if err != nil {
		return err
	}
	switch task {
	case "backup":
		return backupManager.RunNow(v.ID)
	case "verify":
		return backupManager.VerifyNow(v.ID, false)
	case "pause":
		return backupManager.SetPaused(v.ID, true)
	case "resume":
		return backupManager.SetPaused(v.ID, false)
	}
	return errors.New("unknown task " + task)
}

func (b backupAGI) Runs(username, id string, limit int) (interface{}, error) {
	_, v, err := b.job(username, id)
	if err != nil {
		return nil, err
	}
	runs, err := backupManager.Runs(v.ID, nil, limit)
	if err != nil {
		return nil, err
	}
	if runs == nil {
		runs = []backupmgr.RunRecord{}
	}
	return runs, nil
}

func (b backupAGI) Snapshots(username, id string) (interface{}, error) {
	_, v, err := b.job(username, id)
	if err != nil {
		return nil, err
	}
	if v.Kind != backupmgr.KindVersioned {
		return nil, errors.New("only versioned backups keep snapshots")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	rp, release, err := backupManager.Repository(ctx, v.ID)
	if err != nil {
		return nil, err
	}
	defer release()
	snaps, err := rp.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]snapshotView, 0, len(snaps))
	for i := len(snaps) - 1; i >= 0; i-- {
		out = append(out, viewSnapshot(snaps[i]))
	}
	return out, nil
}

func (b backupAGI) Status(username string) (interface{}, error) {
	u, err := b.user(username)
	if err != nil {
		return nil, err
	}
	mine := func(j backupmgr.Job) bool { return j.Owner == u.Username }
	var s backupStatus
	for _, v := range backupManager.Jobs(mine) {
		s.Jobs++
		switch {
		case v.Paused:
			s.Paused++
		case v.Health.Level == "never":
			s.Never++
		case v.Health.Level == "ok":
			s.OK++
		case v.Health.Level == "warning":
			s.Warning++
		default:
			s.Error++
		}
		if v.Task != nil {
			s.Running++
		}
	}
	s.Waiting = len(backupManager.Pending(mine))
	return s, nil
}
