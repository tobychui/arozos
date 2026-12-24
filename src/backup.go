package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/guard"
	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/mirror"
	fs "imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/notification"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/share"
	"imuslab.com/arozos/mod/storage/du"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	backup.go

	Starts the Backup Center (mod/backup/manager) and its endpoints. The
	manager runs mirror, sync and versioned jobs (the snapshot endpoints
	are in backup.snapshots.go); this file gives it ArozOS drives as
	the job owner sees them (backupHost), sends its notifications and
	decides who may see or change which job: a user their own jobs, an
	administrator every job.

	Endpoints that change anything ask for a CSRF token (csrft).
*/

const backupModuleName = "Backup Center"

// backupManager is nil when the Backup Center could not start.
var backupManager *backupmgr.Manager

// backupToolsDir holds the arozbackup command for each system, which
// releases put there (src/Makefile) and "put the restore tool on this
// disk" copies next to a backup.
var backupToolsDir = filepath.Join("./system", "backup", "tools")

// BackupCenterInit starts the Backup Center. Drives must be mounted.
func BackupCenterInit() {
	m, err := backupmgr.New(backupmgr.Options{
		DataDir:          filepath.Join("./system", "backup"),
		Host:             backupHost{},
		Logger:           logger.NewSlog("Backup"),
		HostName:         *host_name,
		CacheDir:         filepath.Join(*tmp_directory, "backup"), //tmp_directory already ends in tmp/ (main.go)
		SnapshotsChanged: snapshotDriveChanged,
		Dial:             backupDialFor,
	})
	if err != nil {
		systemWideLogger.PrintAndLog("Backup", "Backup Center disabled", err)
		return
	}
	backupManager = m
	m.Start()

	//The list of backups in System Settings > Disk & Storage: the user's
	//own, or every user's for an administrator (the page asks with all=true)
	registerSetting(settingModule{
		Name:     "Backups",
		Desc:     "Backups made in Backup Center",
		IconPath: "Backup Center/img/module_icon.svg",
		Group:    "Disk",
		StartDir: "SystemAO/disk/backups/backups.html",
	})

	router := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  backupModuleName,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/tasks") {
				//The desktop asks every user: no access means nothing to show
				utils.SendJSONResponse(w, "[]")
				return
			}
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	router.HandleFunc("/system/backup/overview", handleBackupOverview)
	router.HandleFunc("/system/backup/drives", handleBackupDrives)
	router.HandleFunc("/system/backup/jobs/list", handleBackupJobList)
	router.HandleFunc("/system/backup/jobs/get", handleBackupJobGet)
	router.HandleFunc("/system/backup/jobs/add", handleBackupJobAdd)
	router.HandleFunc("/system/backup/jobs/edit", handleBackupJobEdit)
	router.HandleFunc("/system/backup/jobs/remove", handleBackupJobAction)
	router.HandleFunc("/system/backup/jobs/pause", handleBackupJobAction)
	router.HandleFunc("/system/backup/jobs/resume", handleBackupJobAction)
	router.HandleFunc("/system/backup/jobs/run", handleBackupJobAction)
	router.HandleFunc("/system/backup/jobs/verify", handleBackupJobAction)
	router.HandleFunc("/system/backup/jobs/cancel", handleBackupJobAction)
	router.HandleFunc("/system/backup/jobs/repair", handleBackupJobAction)
	router.HandleFunc("/system/backup/jobs/drill", handleBackupJobAction)
	backupSnapshotRoutes(router)
	backupRemoteRoutes(router)
	backupCopyRoutes(router)
	router.HandleFunc("/system/backup/runs/list", handleBackupRunList)
	router.HandleFunc("/system/backup/runs/get", handleBackupRunGet)
	router.HandleFunc("/system/backup/runs/clear", handleBackupRunClear)
	router.HandleFunc("/system/backup/guard/pending", handleBackupPending)
	router.HandleFunc("/system/backup/guard/decide", handleBackupDecide)
	router.HandleFunc("/system/backup/targets/list", handleBackupTargets)
	router.HandleFunc("/system/backup/targets/tool", handleBackupTool)
	router.HandleFunc("/system/backup/tasks", handleBackupTasks)

	adminRouter := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  backupModuleName,
		AdminOnly:   true,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	adminRouter.HandleFunc("/system/backup/settings", handleBackupSettings)
	backupParityRoutes(adminRouter)
	backupVaultRoutes(adminRouter)
}

// BackupCenterShutdown stops the running backups; they continue where they
// were at their next run.
func BackupCenterShutdown() {
	if backupManager != nil {
		backupManager.Close()
	}
}

// --- host ------------------------------------------------------------------

// backupHost gives the manager ArozOS drives, as each job owner sees them.
type backupHost struct{}

// backupQuota charges a job's writes to its owner's storage quota.
type backupQuota struct {
	u *user.User
}

func (q backupQuota) HaveSpace(size int64) bool { return q.u.StorageQuota.HaveSpace(size) }
func (q backupQuota) Allocate(size int64)       { q.u.StorageQuota.AllocateSpace(size) }
func (q backupQuota) Reclaim(size int64)        { q.u.StorageQuota.ReclaimSpace(size) }

// backupDriveOf finds the drive of a virtual path: an ordinary drive, or a
// drive set aside for backups.
func backupDriveOf(userinfo *user.User, vpath string) (*fs.FileSystemHandler, error) {
	fsh, err := userinfo.GetFileSystemHandlerFromVirtualPath(vpath)
	if err != nil {
		fsh, err = userinfo.GetBackupDriveFromVirtualPath(vpath)
	}
	if err != nil {
		return nil, driveMissing{"the drive of " + vpath + " cannot be found"}
	}
	if fsh.Closed {
		return nil, driveMissing{"the drive " + fsh.Name + " is not mounted"}
	}
	if share.IsSharedDrive(fsh) || isSnapshotDrive(fsh) || fsh.UUID == "tmp" {
		return nil, errors.New("files on " + fsh.Name + " cannot be backed up from or to")
	}
	return fsh, nil
}

func (backupHost) Resolve(owner, vpath string) (backupmgr.Location, error) {
	userinfo, err := userHandler.GetUserInfoFromUsername(owner)
	if err != nil {
		return backupmgr.Location{}, errors.New("the owner of this backup no longer exists")
	}
	fsh, err := backupDriveOf(userinfo, vpath)
	if err != nil {
		return backupmgr.Location{}, err
	}
	rpath, err := fsh.FileSystemAbstraction.VirtualPathToRealPath(vpath, owner)
	if err != nil {
		return backupmgr.Location{}, errors.New(vpath + " is not a usable folder")
	}
	folder := adapter.Folder{VPath: vpath, FS: fsh.FileSystemAbstraction, Root: rpath, ReadOnly: fsh.ReadOnly}
	if !fsh.RequireBuffer && !arozfs.IsNetworkDrive(fsh.Filesystem) {
		abs, err := filepath.Abs(rpath)
		if err != nil {
			return backupmgr.Location{}, err
		}
		folder.Local = abs
	}
	folder.Permissions = fsh.Filesystem == "sftp"
	loc := backupmgr.Location{Folder: folder, Access: userinfo, Drive: fsh.Name}
	if fsh.Hierarchy == "user" && userinfo.StorageQuota != nil {
		loc.Quota = backupQuota{u: userinfo}
	}
	return loc, nil
}

// PerUser reports whether a drive keeps a folder per user, so the same path
// is another folder for each of them.
func (backupHost) PerUser(vpath string) bool {
	id, _, _ := strings.Cut(vpath, ":")
	for _, fsh := range GetAllLoadedFsh() {
		if fsh.UUID == id {
			return fsh.Hierarchy == "user" || fsh.Hierarchy == "backup"
		}
	}
	return false
}

func (backupHost) Notify(owner string, n backupmgr.Notice) {
	sendBackupNotice([]string{owner}, n, "#job="+n.JobID)
}

// sendBackupNotice sends a notification that opens the Backup Center at a
// page (the fragment of its address).
func sendBackupNotice(receivers []string, n backupmgr.Notice, page string) {
	priority := notification.PriorityLow
	switch n.Level {
	case "warning":
		priority = notification.PriorityMedium
	case "error":
		priority = notification.PriorityHigh
	}
	open, _ := json.Marshal(map[string]interface{}{
		"url":     "Backup Center/index.html" + page,
		"title":   backupModuleName,
		"appicon": "Backup Center/img/module_icon.svg",
		"width":   1080,
		"height":  700,
	})
	sendUserNotification(&notification.NotificationPayload{
		ID:        "backup-" + strconv.FormatInt(time.Now().UnixNano(), 10),
		Title:     n.Title,
		Message:   n.Message,
		Receiver:  receivers,
		Sender:    backupModuleName,
		Priority:  priority,
		Timestamp: time.Now().Unix(),
		Payload:   string(open),
	})
}

// --- helpers -----------------------------------------------------------------

// backupUser returns the signed-in user, or answers the request itself.
func backupUser(w http.ResponseWriter, r *http.Request, change bool) (*user.User, bool) {
	userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		utils.SendErrorResponse(w, "User not logged in")
		return nil, false
	}
	if backupManager == nil || moduleHandler.IsModuleDisabled(backupModuleName) {
		utils.SendErrorResponse(w, "The Backup Center is not running")
		return nil, false
	}
	if change {
		if r.Method != http.MethodPost {
			utils.SendErrorResponse(w, "Use POST")
			return nil, false
		}
		if !CSRFTokenManager.HandleTokenValidation(w, r) {
			utils.SendErrorResponse(w, "Invalid CSRF token")
			return nil, false
		}
	}
	return userinfo, true
}

// backupScope decides which jobs a listing shows: a user's own, or for an
// administrator who asks with all=true, everyone's.
func backupScope(userinfo *user.User, r *http.Request) func(backupmgr.Job) bool {
	all, _ := utils.GetPara(r, "all")
	if all == "true" && userinfo.IsAdmin() {
		return nil
	}
	return func(j backupmgr.Job) bool { return j.Owner == userinfo.Username }
}

// backupJobFor finds a job the user may see and change: their own, or any
// for an administrator. Others' jobs look like missing ones.
func backupJobFor(userinfo *user.User, id string) (backupmgr.JobView, bool) {
	v, ok := backupManager.Job(id)
	if !ok || (v.Owner != userinfo.Username && !userinfo.IsAdmin()) {
		return backupmgr.JobView{}, false
	}
	return v, true
}

func sendBackupJSON(w http.ResponseWriter, v interface{}) {
	js, err := json.Marshal(v)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendJSONResponse(w, string(js))
}

// backupError turns a manager error into the message the web app shows.
func backupError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, backupmgr.ErrNoJob):
		utils.SendErrorResponse(w, "This backup no longer exists")
	case errors.Is(err, backupmgr.ErrBusy):
		utils.SendErrorResponse(w, "This backup is running; wait for it to finish")
	default:
		utils.SendErrorResponse(w, err.Error())
	}
}

// --- jobs --------------------------------------------------------------------

func handleBackupJobList(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	sendBackupJSON(w, backupManager.Jobs(backupScope(userinfo, r)))
}

func handleBackupJobGet(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	id, _ := utils.GetPara(r, "id")
	v, found := backupJobFor(userinfo, id)
	if !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	sendBackupJSON(w, v)
}

// backupJobInput is what the web app sends for a new or changed job. The
// owner never comes from the request.
type backupJobInput struct {
	ID          string             `json:"id"`
	Name        string             `json:"name"`
	Kind        string             `json:"kind"`
	Source      string             `json:"source"`
	Target      string             `json:"target"`
	Schedule    backupmgr.Schedule `json:"schedule"`
	Settings    mirror.Settings    `json:"settings"`
	Limits      guard.Limits       `json:"limits"`
	Unattended  string             `json:"unattended"`
	Notify      string             `json:"notify"`
	Limit       int64              `json:"limit"`
	UseNonEmpty bool               `json:"useNonEmpty"`
	// Versioned jobs. The passphrase or recovery kit is only read when a
	// job is added or moved to another folder, and never sent back.
	Versioned   backupmgr.VersionedSettings `json:"versioned"`
	Passphrase  string                      `json:"passphrase"`
	RecoveryKit string                      `json:"recoveryKit"`
	Paused      bool                        `json:"paused"`
	Checks      backupmgr.Checks            `json:"checks"`
}

func readBackupJob(r *http.Request) (backupmgr.Job, error) {
	raw, err := utils.PostPara(r, "job")
	if err != nil {
		return backupmgr.Job{}, errors.New("no job given")
	}
	var in backupJobInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return backupmgr.Job{}, errors.New("the job is not valid JSON")
	}
	if in.Kind != backupmgr.KindVersioned {
		in.Settings.Mode = mirror.Mode(in.Kind)
	}
	return backupmgr.Job{
		ID:          in.ID,
		Name:        in.Name,
		Kind:        in.Kind,
		Source:      in.Source,
		Target:      in.Target,
		Schedule:    in.Schedule,
		Settings:    in.Settings,
		Limits:      in.Limits,
		Unattended:  in.Unattended,
		Notify:      in.Notify,
		Limit:       in.Limit,
		UseNonEmpty: in.UseNonEmpty,
		Versioned:   in.Versioned,
		Passphrase:  in.Passphrase,
		RecoveryKit: in.RecoveryKit,
		Paused:      in.Paused,
		Checks:      in.Checks,
	}, nil
}

func handleBackupJobAdd(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	j, err := readBackupJob(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	j.Owner = userinfo.Username
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	v, err := backupManager.Add(ctx, j)
	if err != nil {
		backupError(w, err)
		return
	}
	if run, _ := utils.PostPara(r, "runNow"); run == "true" {
		backupManager.RunNow(v.ID)
	}
	sendBackupJSON(w, v)
}

func handleBackupJobEdit(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	j, err := readBackupJob(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if _, found := backupJobFor(userinfo, j.ID); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	v, err := backupManager.Update(ctx, j)
	if err != nil {
		backupError(w, err)
		return
	}
	sendBackupJSON(w, v)
}

// handleBackupJobAction handles remove, pause, resume, run, verify (with
// repair=true to mark damaged copies, or for a versioned job to read all
// stored data), cancel, repair (read everything and repair the damage) and
// drill (restore a few files and compare them) of one job (POST id).
func handleBackupJobAction(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	if _, found := backupJobFor(userinfo, id); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	var err error
	switch filepath.Base(r.URL.Path) {
	case "remove":
		err = backupManager.Remove(id)
	case "pause":
		err = backupManager.SetPaused(id, true)
	case "resume":
		err = backupManager.SetPaused(id, false)
	case "run":
		err = backupManager.RunNow(id)
	case "verify":
		repair, _ := utils.PostPara(r, "repair")
		err = backupManager.VerifyNow(id, repair == "true")
	case "cancel":
		err = backupManager.Cancel(id)
	case "repair":
		err = backupManager.RepairNow(id)
	case "drill":
		err = backupManager.DrillNow(id)
	default:
		err = errors.New("unknown action")
	}
	if err != nil {
		backupError(w, err)
		return
	}
	utils.SendOK(w)
}

// --- runs, decisions, tasks ---------------------------------------------------

func handleBackupRunList(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	limit := 100
	if l, err := utils.GetPara(r, "limit"); err == nil {
		if n, err := strconv.Atoi(l); err == nil && n > 0 && n <= 1000 {
			limit = n
		}
	}
	jobID, _ := utils.GetPara(r, "job")
	if jobID != "" && !backupRunsOf(userinfo, jobID) {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	scope := backupScope(userinfo, r)
	runs, err := backupManager.Runs(jobID, func(rec backupmgr.RunRecord) bool {
		return jobID != "" || scope == nil || backupRunMine(userinfo, rec)
	}, limit)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendBackupJSON(w, runs)
}

// handleBackupRunClear empties the run history (POST): the user's own
// records, or with all=true for an administrator, everyone's. Backups and
// their snapshots are not touched.
func handleBackupRunClear(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	var drop func(backupmgr.RunRecord) bool
	if backupScope(userinfo, r) != nil {
		drop = func(rec backupmgr.RunRecord) bool { return backupRunMine(userinfo, rec) }
	}
	n, err := backupManager.ClearRuns(drop)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendBackupJSON(w, map[string]int{"cleared": n})
}

func handleBackupRunGet(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	jobID, _ := utils.GetPara(r, "job")
	key, _ := utils.GetPara(r, "key")
	if !backupRunsOf(userinfo, jobID) {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	rec, found := backupManager.Run(jobID, key)
	if !found {
		utils.SendErrorResponse(w, "This run is no longer in the history")
		return
	}
	sendBackupJSON(w, rec)
}

func handleBackupPending(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	sendBackupJSON(w, backupManager.Pending(backupScope(userinfo, r)))
}

// handleBackupDecide answers a run waiting on a safety check: POST id and
// decision = apply | skip | cancel.
func handleBackupDecide(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	if _, found := backupJobFor(userinfo, id); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	var d guard.Decision
	switch decision, _ := utils.PostPara(r, "decision"); decision {
	case "apply":
		d = guard.Apply
	case "skip":
		d = guard.Skip
	case "cancel":
		d = guard.Cancel
	default:
		utils.SendErrorResponse(w, "unknown decision")
		return
	}
	if err := backupManager.Decide(id, d); err != nil {
		utils.SendErrorResponse(w, "This backup is no longer waiting for a decision")
		return
	}
	utils.SendOK(w)
}

// backgroundBackup is a queued or running backup as the desktop's
// background task panel shows it (web/script/desktop/backgroundtasks.js).
type backgroundBackup struct {
	ID      string  `json:"id"`
	Name    string  `json:"name"`
	Kind    string  `json:"kind"`
	State   string  `json:"state"`
	Phase   string  `json:"phase"`
	Percent float64 `json:"percent"`
	Source  string  `json:"source"`
	Target  string  `json:"target"`
}

// handleBackupTasks lists (GET) the user's queued and running backups, or
// cancels one (POST id, flag = cancel).
func handleBackupTasks(w http.ResponseWriter, r *http.Request) {
	userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		utils.SendErrorResponse(w, "User not logged in")
		return
	}
	if backupManager == nil || moduleHandler.IsModuleDisabled(backupModuleName) {
		if r.Method == http.MethodGet {
			utils.SendJSONResponse(w, "[]")
		} else {
			utils.SendErrorResponse(w, "The Backup Center is not running")
		}
		return
	}
	admin := userinfo.IsAdmin()
	mine := func(j backupmgr.Job) bool {
		return j.Owner == userinfo.Username || (admin && j.Kind == backupmgr.KindParity)
	}
	if r.Method != http.MethodPost {
		list := []backgroundBackup{}
		for _, t := range backupManager.Tasks(mine) {
			list = append(list, backgroundBackup{
				ID: t.JobID, Name: t.JobName, Kind: t.Kind, State: t.State, Phase: t.Phase,
				Percent: t.Percent, Source: t.Source, Target: t.Target,
			})
		}
		sendBackupJSON(w, list)
		return
	}
	id, _ := utils.PostPara(r, "id")
	if flag, _ := utils.PostPara(r, "flag"); flag != "cancel" {
		utils.SendErrorResponse(w, "a backup can only be canceled here")
		return
	}
	if v, found := backupManager.Job(id); !(found && v.Owner == userinfo.Username) && !(admin && backupManager.HasParitySet(id)) {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	if err := backupManager.Cancel(id); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// --- drives and targets -------------------------------------------------------

// backupDrive is a drive a user may back up into.
type backupDrive struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Kind       string `json:"kind"` // local, network or backup (set aside for backups)
	Filesystem string `json:"filesystem"`
	// KeepsTimes: mirror and sync need a drive that keeps modification
	// times; FTP, WebDAV and S3 do not.
	KeepsTimes bool  `json:"keepsTimes"`
	Free       int64 `json:"free"` // -1 when unknown
	Total      int64 `json:"total"`
	Writable   bool  `json:"writable"`
}

func backupDriveInfo(userinfo *user.User, fsh *fs.FileSystemHandler, kind string) backupDrive {
	d := backupDrive{
		ID:         fsh.UUID,
		Name:       fsh.Name,
		Kind:       kind,
		Filesystem: fsh.Filesystem,
		KeepsTimes: true,
		Free:       -1,
		Total:      -1,
		Writable:   !fsh.ReadOnly && userinfo.CanWrite(fsh.UUID+":/"),
	}
	switch fsh.Filesystem {
	case "ftp", "webdav", "s3":
		d.KeepsTimes = false
	}
	if kind != "network" && fsh.Path != "" {
		if abs, err := filepath.Abs(fsh.Path); err == nil {
			if st, err := os.Stat(abs); err == nil && st.IsDir() {
				usage := du.NewDiskUsage(abs)
				d.Free, d.Total = int64(usage.Available()), int64(usage.Size())
			}
		}
	}
	return d
}

// handleBackupDrives lists the drives the user can back up from (read) or
// into (write), drives set aside for backups first.
func handleBackupDrives(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	list := []backupDrive{}
	for _, fsh := range userinfo.GetBackupDrives() {
		list = append(list, backupDriveInfo(userinfo, fsh, "backup"))
	}
	for _, fsh := range userinfo.GetAllFileSystemHandler() {
		if share.IsSharedDrive(fsh) || isSnapshotDrive(fsh) || fsh.UUID == "tmp" {
			continue
		}
		kind := "local"
		if fsh.RequireBuffer || arozfs.IsNetworkDrive(fsh.Filesystem) {
			kind = "network"
		}
		list = append(list, backupDriveInfo(userinfo, fsh, kind))
	}
	sendBackupJSON(w, list)
}

// backupTarget is one job's backup location on the Targets page.
type backupTarget struct {
	JobID    string                   `json:"jobId"`
	JobName  string                   `json:"jobName"`
	Owner    string                   `json:"owner"`
	Kind     string                   `json:"kind"`
	Target   string                   `json:"target"`
	Drive    *backupDrive             `json:"drive"`
	Remote   *backupRemoteBrief       `json:"remote,omitempty"`
	Error    string                   `json:"error,omitempty"` // why the drive cannot be reached
	Verified *backupmgr.RunRecord     `json:"verified,omitempty"`
	Drilled  *backupmgr.RunRecord     `json:"drilled,omitempty"` // the last restore test
	Tools    []string                 `json:"tools"`
	Health   backupmgr.Health         `json:"health"`
	Space    *backupmgr.SpaceForecast `json:"space,omitempty"`
	Disk     *backupmgr.DiskHealth    `json:"disk,omitempty"` // SMART of the disk under it
}

// handleBackupTargets describes where each of the user's backups lives.
func handleBackupTargets(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	out := []backupTarget{}
	for _, v := range backupManager.Jobs(backupScope(userinfo, r)) {
		t := backupTarget{JobID: v.ID, JobName: v.Name, Owner: v.Owner, Kind: v.Kind, Target: v.Target, Health: v.Health, Tools: []string{}, Space: v.Space}
		if v.Disks != nil {
			t.Disk = v.Disks.Target
		}
		owner := userinfo
		if v.Owner != userinfo.Username {
			if u, err := userHandler.GetUserInfoFromUsername(v.Owner); err == nil {
				owner = u
			}
		}
		if backupmgr.IsRemoteTarget(v.Target) {
			t.Remote = backupRemoteOf(v.Owner, v.Target)
			if t.Remote == nil {
				t.Error = backupmgr.ErrNoRemote.Error()
			} else if tools, err := backupManager.Tools(ctx, v.ID); err != nil {
				t.Error = err.Error()
			} else {
				for _, f := range tools {
					t.Tools = append(t.Tools, filepath.Base(f.Name))
				}
			}
		} else if fsh, err := backupDriveOf(owner, v.Target); err != nil {
			t.Error = err.Error()
		} else {
			kind := "local"
			if fsh.Hierarchy == "backup" {
				kind = "backup"
			} else if fsh.RequireBuffer || arozfs.IsNetworkDrive(fsh.Filesystem) {
				kind = "network"
			}
			d := backupDriveInfo(owner, fsh, kind)
			t.Drive = &d
			if tools, err := backupManager.Tools(ctx, v.ID); err == nil {
				for _, f := range tools {
					t.Tools = append(t.Tools, filepath.Base(f.Name))
				}
			}
		}
		if runs, err := backupManager.Runs(v.ID, func(rec backupmgr.RunRecord) bool {
			return (rec.Task == backupmgr.TaskVerify || rec.Task == backupmgr.TaskScrub) && rec.Status != "canceled"
		}, 1); err == nil && len(runs) > 0 {
			t.Verified = &runs[0]
		}
		if runs, err := backupManager.Runs(v.ID, func(rec backupmgr.RunRecord) bool {
			return rec.Task == backupmgr.TaskDrill && rec.Status != "canceled"
		}, 1); err == nil && len(runs) > 0 {
			t.Drilled = &runs[0]
		}
		out = append(out, t)
	}
	sendBackupJSON(w, out)
}

// backupToolFiles lists the copies of the arozbackup command this server
// has, one per system.
func backupToolFiles() []string {
	entries, err := os.ReadDir(backupToolsDir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasPrefix(e.Name(), "arozbackup") {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

// handleBackupTool tells (GET) which copies of the restore tool this server
// has, or puts them next to a job's backup (POST id).
func handleBackupTool(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		if _, ok := backupUser(w, r, false); !ok {
			return
		}
		files := backupToolFiles()
		if files == nil {
			files = []string{}
		}
		sendBackupJSON(w, files)
		return
	}
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	if _, found := backupJobFor(userinfo, id); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	files := backupToolFiles()
	if len(files) == 0 {
		utils.SendErrorResponse(w, "This server has no copy of the restore tool; download it from the ArozOS releases page")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	for _, name := range files {
		f, err := os.Open(filepath.Join(backupToolsDir, name))
		if err != nil {
			utils.SendErrorResponse(w, err.Error())
			return
		}
		st, err := f.Stat()
		if err == nil {
			err = backupManager.PutTool(ctx, id, name, f, st.Size())
		}
		f.Close()
		if err != nil {
			utils.SendErrorResponse(w, "Could not copy "+name+": "+err.Error())
			return
		}
	}
	sendBackupJSON(w, files)
}

// --- overview and settings -----------------------------------------------------

// handleBackupOverview is everything the Overview page shows in one answer.
func handleBackupOverview(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	scope := backupScope(userinfo, r)
	runs, _ := backupManager.Runs("", func(rec backupmgr.RunRecord) bool {
		return scope == nil || backupRunMine(userinfo, rec)
	}, 8)
	jobs := backupManager.Jobs(scope)
	sets := []backupmgr.ParityView{}
	if userinfo.IsAdmin() {
		ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
		defer cancel()
		sets = backupManager.ParitySets(ctx)
		// The app asks for a fresh count of unprotected changes once, when
		// it opens: a count reads the folders of every drive in a set.
		if count, _ := utils.GetPara(r, "count"); count == "true" {
			for _, v := range sets {
				backupManager.CountParity(v.ID, false)
			}
		}
	}
	sendBackupJSON(w, map[string]interface{}{
		"parity":      sets,
		"jobs":        jobs,
		"pending":     backupManager.Pending(scope),
		"runs":        runs,
		"me":          userinfo.Username,
		"isAdmin":     userinfo.IsAdmin(),
		"tools":       len(backupToolFiles()) > 0,
		"unprotected": backupUnprotected(userinfo, jobs),
	})
}

// backupUnprotectedDrive is a drive of the user that no backup reads from.
type backupUnprotectedDrive struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// backupUnprotected lists the local drives the user may write to that none
// of their backups reads from or writes into: their files there have no
// second copy made by Backup Center. A parity set is no copy, so the data
// drives of one are still listed.
func backupUnprotected(userinfo *user.User, jobs []backupmgr.JobView) []backupUnprotectedDrive {
	used := map[string]bool{}
	for _, j := range jobs {
		if j.Owner != userinfo.Username {
			continue
		}
		used[strings.SplitN(j.Source, ":/", 2)[0]] = true
		if !backupmgr.IsRemoteTarget(j.Target) {
			used[strings.SplitN(j.Target, ":/", 2)[0]] = true
		}
	}
	for _, id := range backupManager.ParityDriveIDs() {
		used[id] = true // a parity drive holds nothing of its own
	}
	out := []backupUnprotectedDrive{}
	for _, fsh := range userinfo.GetAllFileSystemHandler() {
		if used[fsh.UUID] || fsh.Closed || fsh.ReadOnly || fsh.UUID == "tmp" || share.IsSharedDrive(fsh) || isSnapshotDrive(fsh) ||
			fsh.RequireBuffer || arozfs.IsNetworkDrive(fsh.Filesystem) || !userinfo.CanWrite(fsh.UUID+":/") {
			continue
		}
		out = append(out, backupUnprotectedDrive{ID: fsh.UUID, Name: fsh.Name})
	}
	return out
}

// handleBackupSettings reads (GET) or changes (POST workers, limit) the
// administrator's settings.
func handleBackupSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		if _, ok := backupUser(w, r, false); !ok {
			return
		}
		sendBackupJSON(w, backupManager.Settings())
		return
	}
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	workers, err := utils.PostInt(r, "workers")
	if err != nil {
		utils.SendErrorResponse(w, "workers not given")
		return
	}
	limit, _ := utils.PostInt(r, "limit")
	if err := backupManager.SetSettings(backupmgr.Settings{Workers: workers, Limit: int64(limit)}); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}
