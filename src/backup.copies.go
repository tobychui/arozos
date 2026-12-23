package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"time"

	backupmgr "imuslab.com/arozos/mod/backup/manager"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/utils"
)

/*
	Backup Center - copies of a backup

	A job may keep its backup in up to three more places (mod/backup/manager,
	copies.go). The owner of the job, or an administrator, manages them:

	/system/backup/copies/add      POST job, copy (JSON), runNow
	/system/backup/copies/edit     POST job, copy (JSON with its id)
	/system/backup/copies/remove   POST job, copy (id); the files stay
	/system/backup/copies/run      POST job, copy (id), check
*/

func backupCopyRoutes(router *prout.RouterDef) {
	router.HandleFunc("/system/backup/copies/add", handleBackupCopySave)
	router.HandleFunc("/system/backup/copies/edit", handleBackupCopySave)
	router.HandleFunc("/system/backup/copies/remove", handleBackupCopyAction)
	router.HandleFunc("/system/backup/copies/run", handleBackupCopyAction)
}

// backupCopyInput is what the web app sends for a copy.
type backupCopyInput struct {
	ID       string             `json:"id"`
	Target   string             `json:"target"`
	Schedule backupmgr.Schedule `json:"schedule"`
	Limit    int64              `json:"limit"`
	Paused   bool               `json:"paused"`
}

func handleBackupCopySave(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	jobID, _ := utils.PostPara(r, "job")
	if _, found := backupJobFor(userinfo, jobID); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	raw, err := utils.PostPara(r, "copy")
	if err != nil {
		utils.SendErrorResponse(w, "no copy given")
		return
	}
	var in backupCopyInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		utils.SendErrorResponse(w, "the copy is not valid JSON")
		return
	}
	c := backupmgr.Copy{ID: in.ID, Target: in.Target, Schedule: in.Schedule, Limit: in.Limit, Paused: in.Paused}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	var v backupmgr.JobView
	if filepath.Base(r.URL.Path) == "add" {
		v, err = backupManager.AddCopy(ctx, jobID, c)
		if err == nil && len(v.Copies) > 0 {
			if run, _ := utils.PostPara(r, "runNow"); run == "true" {
				if err := backupManager.RunCopy(jobID, v.Copies[len(v.Copies)-1].ID, false); err != nil && !errors.Is(err, backupmgr.ErrBusy) {
					backupError(w, err)
					return
				}
			}
		}
	} else {
		v, err = backupManager.UpdateCopy(ctx, jobID, c)
	}
	if err != nil {
		backupCopyError(w, err)
		return
	}
	sendBackupJSON(w, v)
}

// handleBackupCopyAction removes a copy, or runs it (check=true also reads
// all of the copy).
func handleBackupCopyAction(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	jobID, _ := utils.PostPara(r, "job")
	if _, found := backupJobFor(userinfo, jobID); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	copyID, _ := utils.PostPara(r, "copy")
	var err error
	switch filepath.Base(r.URL.Path) {
	case "remove":
		err = backupManager.RemoveCopy(jobID, copyID)
	case "run":
		check, _ := utils.PostPara(r, "check")
		err = backupManager.RunCopy(jobID, copyID, check == "true")
	default:
		err = errors.New("unknown action")
	}
	if err != nil {
		backupCopyError(w, err)
		return
	}
	utils.SendOK(w)
}

func backupCopyError(w http.ResponseWriter, err error) {
	if errors.Is(err, backupmgr.ErrNoCopy) {
		utils.SendErrorResponse(w, "This copy no longer exists")
		return
	}
	backupError(w, err)
}
