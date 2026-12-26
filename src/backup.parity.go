package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"time"

	"imuslab.com/arozos/mod/backup/guard"
	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/parity"
	"imuslab.com/arozos/mod/disk/smart"
	fs "imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/share"
	"imuslab.com/arozos/mod/storage/du"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	backup.parity.go

	Parity sets of the Backup Center: whole drives of this server protected
	by one or two parity drives (mod/backup/manager/parity.go). A set reads
	and writes drives with the system's rights, as a RAID array does, so
	every endpoint here is for administrators only.
*/

// wholeDrive lets a parity set use all of a drive for as long as it is
// mounted: a drive that is reloaded or unmounted gets a new handler.
type wholeDrive struct{ fsh *fs.FileSystemHandler }

func (d wholeDrive) CanRead(string) bool  { return !d.fsh.Closed }
func (d wholeDrive) CanWrite(string) bool { return !d.fsh.Closed && !d.fsh.ReadOnly }

// parityDriveRoot returns the folder a drive is mounted on when a parity
// set may use the drive: a local disk, not a network or virtual drive.
func parityDriveRoot(fsh *fs.FileSystemHandler) (string, error) {
	if fsh.Closed {
		return "", driveMissing{"the drive " + fsh.Name + " is not mounted"}
	}
	if fsh.UUID == "tmp" || fsh.Path == "" || fsh.RequireBuffer || share.IsSharedDrive(fsh) || isSnapshotDrive(fsh) || arozfs.IsNetworkDrive(fsh.Filesystem) {
		return "", errors.New(fsh.Name + " is not a disk of this server")
	}
	abs, err := filepath.Abs(fsh.Path)
	if err != nil {
		return "", err
	}
	if st, err := os.Stat(abs); err != nil || !st.IsDir() {
		return "", driveMissing{"the drive " + fsh.Name + " is not connected"}
	}
	return abs, nil
}

// ParityDrives lists the local, writable drives of every storage pool.
func (backupHost) ParityDrives() []backupmgr.ParityDrive {
	out := []backupmgr.ParityDrive{}
	for _, fsh := range GetAllLoadedFsh() {
		root, err := parityDriveRoot(fsh)
		if err != nil || fsh.ReadOnly {
			continue
		}
		d := backupmgr.ParityDrive{ID: fsh.UUID, Name: fsh.Name, Layout: fsh.Hierarchy}
		if usage := du.NewDiskUsage(root); usage != nil {
			d.Free, d.Total = int64(usage.Available()), int64(usage.Size())
		}
		if disks, err := smart.DisksOf(root); err == nil {
			d.Disks = disks
		}
		out = append(out, d)
	}
	sort.Slice(out, func(a, b int) bool {
		if out[a].Name != out[b].Name {
			return out[a].Name < out[b].Name
		}
		return out[a].ID < out[b].ID
	})
	return out
}

// WholeDrive opens a drive from its top folder, above the folders of its
// users.
func (backupHost) WholeDrive(id string) (backupmgr.Location, error) {
	fsh, err := GetFsHandlerByUUID(id)
	if err != nil {
		return backupmgr.Location{}, driveMissing{"the drive " + id + " is not mounted"}
	}
	root, err := parityDriveRoot(fsh)
	if err != nil {
		return backupmgr.Location{Drive: fsh.Name}, err
	}
	return backupmgr.Location{
		Folder: adapter.Folder{VPath: id + ":/", FS: fsh.FileSystemAbstraction, Root: fsh.Path, Local: root, ReadOnly: fsh.ReadOnly},
		Access: wholeDrive{fsh},
		Drive:  fsh.Name,
	}, nil
}

// DriveHealth asks the disk under a whole drive how it is doing.
func (backupHost) DriveHealth(id string) (backupmgr.DiskHealth, error) {
	if !*allow_hardware_management {
		return backupmgr.DiskHealth{}, backupmgr.ErrNoDiskHealth
	}
	fsh, err := GetFsHandlerByUUID(id)
	if err != nil {
		return backupmgr.DiskHealth{}, backupmgr.ErrNoDiskHealth
	}
	root, err := parityDriveRoot(fsh)
	if err != nil {
		return backupmgr.DiskHealth{}, backupmgr.ErrNoDiskHealth
	}
	return diskHealthAt(root)
}

// NotifyAdmins sends a notice about a parity set to every administrator.
func (backupHost) NotifyAdmins(n backupmgr.Notice) {
	admins := []string{}
	for _, name := range authAgent.ListUsers() {
		if u, err := userHandler.GetUserInfoFromUsername(name); err == nil && u.IsAdmin() {
			admins = append(admins, name)
		}
	}
	page := "#parity"
	if n.JobID != "" {
		page += "=" + n.JobID
	}
	if len(admins) > 0 {
		sendBackupNotice(admins, n, page)
	}
}

// --- endpoints -------------------------------------------------------------------

func backupParityRoutes(adminRouter *prout.RouterDef) {
	adminRouter.HandleFunc("/system/backup/parity/list", handleParityList)
	adminRouter.HandleFunc("/system/backup/parity/drives", handleParityDrives)
	adminRouter.HandleFunc("/system/backup/parity/check", handleParityCheck)
	adminRouter.HandleFunc("/system/backup/parity/changes", handleParityChanges)
	adminRouter.HandleFunc("/system/backup/parity/create", handleParityCreate)
	adminRouter.HandleFunc("/system/backup/parity/edit", handleParityEdit)
	adminRouter.HandleFunc("/system/backup/parity/import", handleParityImport)
	adminRouter.HandleFunc("/system/backup/parity/rebuild", handleParityRebuild)
	for _, action := range []string{"sync", "scrub", "fix", "count", "pause", "resume", "cancel", "remove"} {
		adminRouter.HandleFunc("/system/backup/parity/"+action, handleParityAction)
	}
}

// parityError answers with a manager error. Doubts about the drives of a
// set are not errors: they come back as {"confirm": [...]}, and the same
// request with confirm=true goes through.
func parityError(w http.ResponseWriter, err error) {
	var doubts *backupmgr.ConfirmError
	switch {
	case errors.As(err, &doubts):
		sendBackupJSON(w, map[string]interface{}{"confirm": doubts.Warnings})
	case errors.Is(err, backupmgr.ErrNoSet):
		utils.SendErrorResponse(w, "This parity set no longer exists")
	case errors.Is(err, backupmgr.ErrBusy):
		utils.SendErrorResponse(w, "This parity set is busy; wait for it to finish")
	default:
		utils.SendErrorResponse(w, err.Error())
	}
}

// handleParityList lists the sets, and counts the unprotected changes of
// those whose last count is old (count=true, sent by the Parity page).
func handleParityList(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, false); !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	list := backupManager.ParitySets(ctx)
	if count, _ := utils.GetPara(r, "count"); count == "true" {
		for i := range list {
			if backupManager.CountParity(list[i].ID, false) == nil {
				if v, ok := backupManager.ParitySet(ctx, list[i].ID); ok {
					list[i] = v
				}
			}
		}
	}
	sendBackupJSON(w, list)
}

// parityDriveChoice is a drive the create and rebuild wizards offer.
type parityDriveChoice struct {
	backupmgr.ParityDrive
	Set string `json:"set,omitempty"` // name of the set it belongs to
}

// handleParityDrives lists the drives for a new set or a rebuild, the sets
// found on drives that are not known here, and the usual excludes.
func handleParityDrives(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, false); !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	drives, used, err := backupManager.ParityDrives()
	if err != nil {
		parityError(w, err)
		return
	}
	found, err := backupManager.FindParity(ctx)
	if err != nil {
		parityError(w, err)
		return
	}
	list := []parityDriveChoice{}
	for _, d := range drives {
		list = append(list, parityDriveChoice{ParityDrive: d, Set: used[d.ID]})
	}
	sendBackupJSON(w, map[string]interface{}{"drives": list, "found": found, "exclude": backupmgr.ParityExclude})
}

// handleParityCheck looks at the drives picked for a new set (GET data and
// parity, drive ids as JSON lists): an error when they cannot form one, else
// what the administrator should know about them.
func handleParityCheck(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, false); !ok {
		return
	}
	ids := func(key string) (list []string) {
		raw, _ := utils.GetPara(r, key)
		if json.Unmarshal([]byte(raw), &list) != nil {
			return nil
		}
		return list
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	doubts, err := backupManager.CheckParityDrives(ctx, ids("data"), ids("parity"))
	if err != nil {
		parityError(w, err)
		return
	}
	if doubts == nil {
		doubts = []backupmgr.ParityWarning{}
	}
	sendBackupJSON(w, map[string]interface{}{"confirm": doubts})
}

// handleParityChanges names the files of a set (GET id) that changed since
// its last sync.
func handleParityChanges(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, false); !ok {
		return
	}
	id, _ := utils.GetPara(r, "id")
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	list, err := backupManager.ParityChanges(ctx, id)
	if err != nil {
		parityError(w, err)
		return
	}
	sendBackupJSON(w, list)
}

// paritySetInput is what the web app sends for a new or changed set.
type paritySetInput struct {
	ID        string             `json:"id"`
	Name      string             `json:"name"`
	Data      []string           `json:"data"`   // drive ids, for a new set
	Parity    []string           `json:"parity"` // drive ids, for a new set
	Schedule  backupmgr.Schedule `json:"schedule"`
	ScrubDays int                `json:"scrubDays"`
	Exclude   []string           `json:"exclude"`
	Limits    guard.Limits       `json:"limits"`
	Notify    string             `json:"notify"`
}

func readParitySet(r *http.Request) (paritySetInput, backupmgr.ParitySet, error) {
	var in paritySetInput
	raw, err := utils.PostPara(r, "set")
	if err != nil {
		return in, backupmgr.ParitySet{}, errors.New("no parity set given")
	}
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return in, backupmgr.ParitySet{}, errors.New("the parity set is not valid JSON")
	}
	return in, backupmgr.ParitySet{
		ID:        in.ID,
		Name:      in.Name,
		Schedule:  in.Schedule,
		ScrubDays: in.ScrubDays,
		Exclude:   in.Exclude,
		Limits:    in.Limits,
		Notify:    in.Notify,
	}, nil
}

// handleParityCreate makes a set (POST set, confirm, syncNow).
func handleParityCreate(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	in, ps, err := readParitySet(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	ps.ID = ""
	confirm, _ := utils.PostPara(r, "confirm")
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	v, err := backupManager.AddParity(ctx, ps, in.Data, in.Parity, confirm == "true")
	if err != nil {
		parityError(w, err)
		return
	}
	if sync, _ := utils.PostPara(r, "syncNow"); sync == "true" {
		backupManager.SyncParity(v.ID, false, false)
	}
	sendBackupJSON(w, v)
}

// handleParityEdit changes a set's name, schedule and options (POST set).
func handleParityEdit(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	_, ps, err := readParitySet(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if err := backupManager.UpdateParity(ps); err != nil {
		parityError(w, err)
		return
	}
	utils.SendOK(w)
}

// handleParityImport takes over a set found on the drives (POST id).
func handleParityImport(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	v, err := backupManager.ImportParity(ctx, id)
	if err != nil {
		parityError(w, err)
		return
	}
	sendBackupJSON(w, v)
}

// handleParityRebuild makes a drive of a set again on the drive to (POST
// id, role, index, to, confirm).
func handleParityRebuild(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	role, _ := utils.PostPara(r, "role")
	to, _ := utils.PostPara(r, "to")
	confirm, _ := utils.PostPara(r, "confirm")
	index, err := utils.PostInt(r, "index")
	if err != nil {
		utils.SendErrorResponse(w, "index not given")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	if err := backupManager.RebuildParity(ctx, id, parity.Role(role), index, to, confirm == "true"); err != nil {
		parityError(w, err)
		return
	}
	utils.SendOK(w)
}

// handleParityAction handles sync (acceptChanges=true after the safety
// check stopped one, acceptDamage=true to protect damaged files as they
// are), scrub (check all of it), fix (files = JSON list of {drive, path} to
// bring back; without it, read everything and repair damage), count, pause,
// resume, cancel and remove (wipe=true deletes the parity from the drives)
// of one set (POST id).
func handleParityAction(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	is := func(key string) bool {
		v, _ := utils.PostPara(r, key)
		return v == "true"
	}
	if _, found := backupManager.ParitySet(r.Context(), id); !found {
		parityError(w, backupmgr.ErrNoSet)
		return
	}
	var err error
	switch path.Base(r.URL.Path) {
	case "sync":
		err = backupManager.SyncParity(id, is("acceptChanges"), is("acceptDamage"))
	case "scrub":
		err = backupManager.ScrubParity(id)
	case "fix":
		var files []parity.FileRef
		if raw, _ := utils.PostPara(r, "files"); raw != "" {
			if json.Unmarshal([]byte(raw), &files) != nil || len(files) == 0 {
				utils.SendErrorResponse(w, "the list of files is not valid")
				return
			}
		}
		err = backupManager.FixParity(id, files)
	case "count":
		err = backupManager.CountParity(id, true)
	case "pause":
		err = backupManager.SetParityPaused(id, true)
	case "resume":
		err = backupManager.SetParityPaused(id, false)
	case "cancel":
		err = backupManager.Cancel(id)
	case "remove":
		if is("wipe") {
			err = backupManager.DissolveParity(id)
		} else {
			err = backupManager.RemoveParity(id)
		}
	default:
		err = errors.New("unknown action")
	}
	if err != nil {
		parityError(w, err)
		return
	}
	utils.SendOK(w)
}

// --- shared with the jobs' endpoints ---------------------------------------------

// backupRunsOf says whether the user may see the history of a job or a
// parity set.
func backupRunsOf(userinfo *user.User, id string) bool {
	if _, ok := backupJobFor(userinfo, id); ok {
		return true
	}
	return userinfo.IsAdmin() && backupManager.HasParitySet(id)
}

// backupRunMine says whether a run belongs in a user's own listing: their
// jobs', and for administrators the parity sets', which are the server's.
func backupRunMine(userinfo *user.User, rec backupmgr.RunRecord) bool {
	if rec.Kind == backupmgr.KindParity {
		return userinfo.IsAdmin()
	}
	return rec.Owner == userinfo.Username
}
