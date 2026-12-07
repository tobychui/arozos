package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/downloader"
	fs "imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	"imuslab.com/arozos/mod/notification"
	prout "imuslab.com/arozos/mod/prouter"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	downloader.go

	Starts the server side download manager behind the Web Downloader
	WebApp and the AGI downloader library (mod/downloader), and gives the
	desktop's background task panel the running downloads of a user.
	Downloads save into the user's drives through downloadFolder, which
	asks for write access on every write and counts files to the quota.
*/

const downloaderModuleName = "Web Downloader"

// downloadManager is nil when the manager could not start.
var downloadManager *downloader.Manager

// DownloaderInit starts the download manager. It must run before AGIInit,
// which hands it to the downloader library.
func DownloaderInit() {
	m, err := downloader.NewManager(downloader.Options{
		DataDir: filepath.Join("./system", "downloader"),
		Host:    downloadHost{},
	})
	if err != nil {
		systemWideLogger.PrintAndLog("Downloader", "Download manager disabled", err)
		return
	}
	downloadManager = m

	router := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  downloaderModuleName,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				//The desktop asks every user: no access means nothing to show
				utils.SendJSONResponse(w, "[]")
				return
			}
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	router.HandleFunc("/system/downloader/tasks", handleDownloaderTasks)
}

// DownloaderShutdown stops the downloads so they continue at the next start.
func DownloaderShutdown() {
	if downloadManager != nil {
		downloadManager.Close()
	}
}

// backgroundDownload is a running, queued or paused download as the
// desktop's background task panel shows it (web/script/desktop/backgroundtasks.js).
type backgroundDownload struct {
	ID       string  `json:"id"`
	Kind     string  `json:"kind"`
	Name     string  `json:"name"`
	Folder   string  `json:"folder"`
	State    string  `json:"state"`
	Phase    string  `json:"phase"`
	Progress float64 `json:"progress"`
	Speed    int64   `json:"speed"`
	Size     int64   `json:"size"`
	Done     int64   `json:"done"`
}

// handleDownloaderTasks lists (GET) or controls (POST id, flag = pause |
// continue | cancel) the running, queued and paused downloads of the user.
// Cancel also deletes what was downloaded so far. Seeding torrents are left
// out: they are finished as far as the user is concerned.
func handleDownloaderTasks(w http.ResponseWriter, r *http.Request) {
	userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		utils.SendErrorResponse(w, "User not logged in")
		return
	}
	if downloadManager == nil || moduleHandler.IsModuleDisabled(downloaderModuleName) {
		if r.Method == http.MethodGet {
			utils.SendJSONResponse(w, "[]")
		} else {
			utils.SendErrorResponse(w, "The download manager is not running")
		}
		return
	}

	if r.Method != http.MethodPost {
		list := []backgroundDownload{}
		for _, t := range downloadManager.List(userinfo.Username) {
			if t.State != downloader.StateRunning && t.State != downloader.StateQueued && t.State != downloader.StatePaused {
				continue
			}
			list = append(list, backgroundDownload{
				ID: t.ID, Kind: t.Kind, Name: t.Name, Folder: t.Folder, State: t.State, Phase: t.Phase,
				Progress: t.Progress, Speed: t.Speed, Size: t.Size, Done: t.Done,
			})
		}
		js, _ := json.Marshal(list)
		utils.SendJSONResponse(w, string(js))
		return
	}

	id, err := utils.PostPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "id not given")
		return
	}
	flag, _ := utils.PostPara(r, "flag")
	switch flag {
	case "pause":
		err = downloadManager.Pause(userinfo.Username, id)
	case "continue":
		err = downloadManager.Resume(userinfo.Username, id)
	case "cancel":
		err = downloadManager.Remove(userinfo.Username, id, true)
	default:
		err = errors.New("unknown flag " + flag)
	}
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// downloadHost connects the download manager to users, drives and
// notifications.
type downloadHost struct{}

func (downloadHost) IsAdmin(username string) bool {
	userinfo, err := userHandler.GetUserInfoFromUsername(username)
	if err != nil {
		return false
	}
	return userinfo.IsAdmin()
}

func (downloadHost) Notify(username string, title string, message string) {
	sendUserNotification(&notification.NotificationPayload{
		ID:        "downloader-" + strconv.FormatInt(time.Now().UnixNano(), 10),
		Title:     title,
		Message:   message,
		Receiver:  []string{username},
		Sender:    downloaderModuleName,
		Priority:  notification.PriorityLow,
		Timestamp: time.Now().Unix(),
	})
}

// OpenFolder checks a destination folder and creates it when missing.
func (downloadHost) OpenFolder(username string, vpath string) (downloader.Folder, error) {
	userinfo, err := userHandler.GetUserInfoFromUsername(username)
	if err != nil {
		return nil, errors.New("This user no longer exists")
	}
	vpath = strings.TrimSpace(vpath)
	fsh, err := userinfo.GetFileSystemHandlerFromVirtualPath(vpath)
	if err != nil {
		return nil, errors.New("The drive of " + vpath + " cannot be found")
	}
	if fsh.Closed {
		return nil, errors.New("The drive of " + vpath + " is not mounted")
	}
	if fsh.ReadOnly || !userinfo.CanWrite(vpath) {
		return nil, errors.New("You cannot save into " + vpath)
	}
	fshAbs := fsh.FileSystemAbstraction
	rpath, err := fshAbs.VirtualPathToRealPath(vpath, username)
	if err != nil {
		return nil, errors.New("This folder cannot be used: " + vpath)
	}
	if !fshAbs.FileExists(rpath) {
		if err := fshAbs.MkdirAll(rpath, 0775); err != nil {
			return nil, errors.New("Cannot create the folder " + vpath)
		}
	} else if !fshAbs.IsDir(rpath) {
		return nil, errors.New(vpath + " is a file, not a folder")
	}
	folder := &downloadFolder{userinfo: userinfo, fsh: fsh, base: strings.TrimSuffix(vpath, "/")}
	if !fsh.RequireBuffer && !arozfs.IsNetworkDrive(fsh.Filesystem) {
		if abs, err := filepath.Abs(rpath); err == nil {
			folder.local = abs
		}
	}
	return folder, nil
}

// downloadFolder is a folder of a user's drives that downloads save into.
type downloadFolder struct {
	userinfo *user.User
	fsh      *fs.FileSystemHandler
	base     string //Virtual path, without the trailing slash
	local    string //Absolute path on this machine, "" for network drives
}

func (f *downloadFolder) LocalPath() string { return f.local }

// vpath returns the virtual path of a name inside the folder; a name may
// hold sub folders but never leave the folder.
func (f *downloadFolder) vpath(name string) (string, error) {
	name = strings.ReplaceAll(name, "\\", "/")
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." {
			return "", errors.New("invalid name " + name)
		}
	}
	return f.base + "/" + name, nil
}

func (f *downloadFolder) realPath(name string) (string, string, error) {
	vpath, err := f.vpath(name)
	if err != nil {
		return "", "", err
	}
	rpath, err := f.fsh.FileSystemAbstraction.VirtualPathToRealPath(vpath, f.userinfo.Username)
	return vpath, rpath, err
}

func (f *downloadFolder) Exists(name string) bool {
	_, rpath, err := f.realPath(name)
	if err != nil {
		return false
	}
	return f.fsh.FileSystemAbstraction.FileExists(rpath)
}

func (f *downloadFolder) HaveSpace(size int64) bool {
	if size <= 0 || f.fsh.Hierarchy != "user" || f.userinfo.StorageQuota == nil {
		return true
	}
	return f.userinfo.StorageQuota.HaveSpace(size)
}

func (f *downloadFolder) Place(name string, localFile string) error {
	vpath, rpath, err := f.realPath(name)
	if err != nil {
		return err
	}
	//Access is asked on every write: a rule may have changed meanwhile
	if !f.userinfo.CanWrite(vpath) {
		return errors.New("You cannot write to this folder")
	}
	fshAbs := f.fsh.FileSystemAbstraction
	dir := arozfs.ToSlash(filepath.Dir(rpath))
	if !fshAbs.FileExists(dir) {
		if err := fshAbs.MkdirAll(dir, 0775); err != nil {
			return err
		}
	}
	if fshAbs.FileExists(rpath) {
		f.userinfo.RemoveOwnershipFromFile(f.fsh, vpath)
		if f.local != "" {
			os.Remove(rpath)
		}
	}
	placed := false
	if f.local != "" {
		if err := os.Rename(localFile, rpath); err == nil {
			os.Chmod(rpath, 0664)
			placed = true
		}
	}
	if !placed {
		src, err := os.Open(localFile)
		if err != nil {
			return err
		}
		err = fshAbs.WriteStream(rpath, src, 0775)
		src.Close()
		if err != nil {
			fshAbs.Remove(rpath)
			return err
		}
		os.Remove(localFile)
	}
	f.userinfo.SetOwnerOfFile(f.fsh, vpath)
	return nil
}

func (f *downloadFolder) Adopt(name string) {
	vpath, _, err := f.realPath(name)
	if err != nil {
		return
	}
	f.userinfo.SetOwnerOfFile(f.fsh, vpath)
}

func (f *downloadFolder) Remove(name string) error {
	vpath, rpath, err := f.realPath(name)
	if err != nil {
		return err
	}
	if !f.userinfo.CanWrite(vpath) {
		return errors.New("You cannot write to this folder")
	}
	fshAbs := f.fsh.FileSystemAbstraction
	if fshAbs.IsDir(rpath) {
		//Give back the space of every file in it
		fshAbs.Walk(rpath, func(p string, info os.FileInfo, err error) error {
			if err == nil && !info.IsDir() {
				if vp, err := fshAbs.RealPathToVirtualPath(p, f.userinfo.Username); err == nil {
					f.userinfo.RemoveOwnershipFromFile(f.fsh, vp)
				}
			}
			return nil
		})
		return fshAbs.RemoveAll(rpath)
	}
	f.userinfo.RemoveOwnershipFromFile(f.fsh, vpath)
	return fshAbs.Remove(rpath)
}
