package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend/remote"
	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/netguard"
	prout "imuslab.com/arozos/mod/prouter"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	backup.remotes.go

	Backup servers ("remotes"): SFTP, SMB, FTP and WebDAV shares and S3
	buckets a user saves as places for backups. Passwords and keys go to
	the manager, which seals them; no endpoint ever sends one back. Sending a
	saved one to a new address needs the user's ArozOS password first.

	A non-administrator's remote connects through netguard, so it cannot
	reach the server's local network. Only administrators may share a
	remote with every user, and set the quota each user gets there.
*/

func backupRemoteRoutes(router *prout.RouterDef) {
	router.HandleFunc("/system/backup/remotes/list", handleBackupRemoteList)
	router.HandleFunc("/system/backup/remotes/test", handleBackupRemoteTest)
	router.HandleFunc("/system/backup/remotes/add", handleBackupRemoteAdd)
	router.HandleFunc("/system/backup/remotes/edit", handleBackupRemoteEdit)
	router.HandleFunc("/system/backup/remotes/confirm", handleBackupRemoteConfirm)
	router.HandleFunc("/system/backup/remotes/remove", handleBackupRemoteRemove)
}

// backupDialFor is how a user's remotes connect: administrators anywhere,
// everyone else off the local network.
func backupDialFor(username string) backupmgr.DialFunc {
	if u, err := userHandler.GetUserInfoFromUsername(username); err == nil && u.IsAdmin() {
		return nil
	}
	return netguard.Dialer(&net.Dialer{}, false)
}

// backupRemoteInput is a remote as the web app sends it. The owner never
// comes from the request.
type backupRemoteInput struct {
	ID     string        `json:"id"`
	Name   string        `json:"name"`
	Config remote.Config `json:"config"`
	Shared bool          `json:"shared"`
	Quota  int64         `json:"quota"`
	Limit  int64         `json:"limit"`
	// Kind "vault" and CertPin are for a vault on another server, which
	// keeps its pairing; only a certificate to trust can change.
	Kind    string `json:"kind"`
	CertPin string `json:"certPin"`
}

// backupSecretInput is the account's secret; nil when the form left it
// unchanged.
type backupSecretInput struct {
	Password      string `json:"password"`
	PrivateKey    string `json:"privateKey"`
	KeyPassphrase string `json:"keyPassphrase"`
}

func readBackupRemote(r *http.Request, userinfo *user.User) (backupmgr.Remote, *remote.Secret, error) {
	raw, err := utils.PostPara(r, "remote")
	if err != nil {
		return backupmgr.Remote{}, nil, errors.New("no server given")
	}
	var in backupRemoteInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return backupmgr.Remote{}, nil, errors.New("the server is not valid JSON")
	}
	in.Config.Host = strings.TrimSpace(in.Config.Host)
	in.Config.User = strings.TrimSpace(in.Config.User)
	in.Config.Path = strings.TrimSpace(in.Config.Path)
	rm := backupmgr.Remote{ID: in.ID, Name: in.Name, Config: in.Config, Limit: in.Limit, Vault: backupVaultInput(in.Kind, in.CertPin)}
	if userinfo.IsAdmin() {
		rm.Shared, rm.Quota = in.Shared, in.Quota
	}
	var sec *remote.Secret
	if raw, err := utils.PostPara(r, "secret"); err == nil && raw != "" {
		var s backupSecretInput
		if err := json.Unmarshal([]byte(raw), &s); err != nil {
			return backupmgr.Remote{}, nil, errors.New("the password is not valid JSON")
		}
		sec = &remote.Secret{Password: s.Password, PrivateKey: s.PrivateKey, KeyPassphrase: s.KeyPassphrase}
	}
	return rm, sec, nil
}

func handleBackupRemoteList(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	if all, _ := utils.GetPara(r, "all"); all == "true" && userinfo.IsAdmin() {
		sendBackupJSON(w, backupManager.AllRemotes())
		return
	}
	sendBackupJSON(w, backupManager.Remotes(userinfo.Username))
}

// handleBackupRemoteTest connects to a server and reports what it found:
// a host key or certificate to confirm, whether it keeps modification
// times, or what went wrong. With an id and no secret, the saved one of
// the user's own remote is used.
func handleBackupRemoteTest(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	rm, sec, err := readBackupRemote(r, userinfo)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	use := remote.Secret{}
	if sec != nil {
		use = *sec
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	if rm.Vault != nil {
		sendBackupJSON(w, backupManager.TestVault(ctx, userinfo.Username, rm.ID, rm.Vault.CertPin))
		return
	}
	sendBackupJSON(w, backupManager.TestRemote(ctx, userinfo.Username, rm.ID, rm.Config, use))
}

func handleBackupRemoteAdd(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	rm, sec, err := readBackupRemote(r, userinfo)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	rm.Owner = userinfo.Username
	if rm.Vault != nil {
		utils.SendErrorResponse(w, errVaultAdd.Error())
		return
	}
	use := remote.Secret{}
	if sec != nil {
		use = *sec
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	v, err := backupManager.AddRemote(ctx, rm, use)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendBackupJSON(w, v)
}

// backupRemoteFor finds a remote the user may change: their own, or any
// for an administrator.
func backupRemoteFor(userinfo *user.User, id string) bool {
	owner, ok := backupManager.RemoteOwner(id)
	return ok && (owner == userinfo.Username || userinfo.IsAdmin())
}

func handleBackupRemoteEdit(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	rm, sec, err := readBackupRemote(r, userinfo)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if !backupRemoteFor(userinfo, rm.ID) {
		utils.SendErrorResponse(w, backupmgr.ErrNoRemote.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	v, err := backupManager.UpdateRemote(ctx, userinfo.Username, rm, sec)
	if errors.Is(err, backupmgr.ErrConfirmPassword) {
		sendBackupJSON(w, backupmgr.RemoteTest{Confirm: true})
		return
	}
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendBackupJSON(w, v)
}

// handleBackupRemoteConfirm lets a saved password go to a new address. The
// password prompt (SystemAO/security/authreq.html) calls it, as for a
// restart of the host.
func handleBackupRemoteConfirm(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	// The user's password stands in for a CSRF token: another site does not
	// know it, and a token would expire while it is being typed.
	if r.Method != http.MethodPost {
		utils.SendErrorResponse(w, "Use POST")
		return
	}
	if !AuthValidateSecureRequest(w, r, false) {
		return
	}
	rm, _, err := readBackupRemote(r, userinfo)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if !backupRemoteFor(userinfo, rm.ID) {
		utils.SendErrorResponse(w, backupmgr.ErrNoRemote.Error())
		return
	}
	backupManager.ConfirmMove(userinfo.Username, rm.ID, rm.Config)
	utils.SendOK(w)
}

func handleBackupRemoteRemove(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	if !backupRemoteFor(userinfo, id) {
		utils.SendErrorResponse(w, backupmgr.ErrNoRemote.Error())
		return
	}
	if err := backupManager.RemoveRemote(id); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// backupRemoteBrief names the server of a job on the Targets page.
type backupRemoteBrief struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Folder     string `json:"folder"`
	KeepsTimes bool   `json:"keepsTimes"`
	Quota      int64  `json:"quota,omitempty"`
	Used       int64  `json:"used,omitempty"`
}

// backupRemoteOf describes the remote of a job's target as its owner sees
// it; nil when it is gone or no longer shared.
func backupRemoteOf(owner, target string) *backupRemoteBrief {
	rest := strings.TrimPrefix(target, backupmgr.RemotePrefix)
	id, folder, _ := strings.Cut(rest, "/")
	v, ok := backupManager.Remote(id, owner)
	if !ok {
		return nil
	}
	b := &backupRemoteBrief{ID: v.ID, Name: v.Name, Kind: v.Kind, Folder: folder, KeepsTimes: v.KeepsTimes}
	if !v.Mine {
		b.Quota, b.Used = v.Quota, v.Used
	}
	return b
}
