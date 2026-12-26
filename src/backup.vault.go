package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/backup/manager/peer"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/utils"
)

/*
	Backup Center - peer vault

	An administrator can let this server keep backups for other ArozOS
	servers (/system/backup/vault*), and pair this server with another
	server's vault, which then is a backup server (/system/backup/remotes/pair).
	The other servers reach the vault at peer.BasePath, outside the session
	router: their requests are signed, see mod/backup/manager/peer.
*/

func backupVaultRoutes(adminRouter *prout.RouterDef) {
	adminRouter.HandleFunc("/system/backup/vault", handleBackupVault)
	adminRouter.HandleFunc("/system/backup/vault/invite", handleBackupVaultInvite)
	adminRouter.HandleFunc("/system/backup/vault/cancelInvites", handleBackupVaultCancel)
	adminRouter.HandleFunc("/system/backup/vault/peer", handleBackupVaultPeer)
	adminRouter.HandleFunc("/system/backup/vault/revoke", handleBackupVaultRevoke)
	adminRouter.HandleFunc("/system/backup/remotes/pair", handleBackupRemotePair)
}

// serveBackupVault answers other servers' requests to this server's vault.
func serveBackupVault(w http.ResponseWriter, r *http.Request) {
	if backupManager == nil || moduleHandler.IsModuleDisabled(backupModuleName) {
		http.NotFound(w, r)
		return
	}
	backupManager.VaultHandler().ServeHTTP(w, r)
}

func handleBackupVault(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		if _, ok := backupUser(w, r, false); !ok {
			return
		}
		sendBackupJSON(w, backupManager.Vault())
		return
	}
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	raw, err := utils.PostPara(r, "vault")
	if err != nil {
		utils.SendErrorResponse(w, "no settings given")
		return
	}
	var s backupmgr.VaultSettings
	if err := json.Unmarshal([]byte(raw), &s); err != nil {
		utils.SendErrorResponse(w, "the settings are not valid JSON")
		return
	}
	// The folder is on the drive of the administrator saving it, unless it
	// stays where another administrator put it.
	old := backupManager.Vault()
	if s.Folder == "" || (s.Folder == old.Folder && old.Owner != "") {
		s.Owner = old.Owner
	} else {
		s.Owner = userinfo.Username
	}
	if s.Owner == "" {
		s.Owner = userinfo.Username
	}
	v, err := backupManager.SetVault(s)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendBackupJSON(w, v)
}

func handleBackupVaultInvite(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	quota, err := utils.PostInt(r, "quota")
	if err != nil {
		quota = -1
	}
	hours, err := utils.PostInt(r, "hours")
	if err != nil || hours <= 0 {
		hours = 24
	}
	line, expires, err := backupManager.VaultInvite(int64(quota), time.Duration(hours)*time.Hour)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendBackupJSON(w, map[string]interface{}{"invite": line, "expires": expires})
}

func handleBackupVaultCancel(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	backupManager.CancelVaultInvites()
	utils.SendOK(w)
}

func handleBackupVaultPeer(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	name, _ := utils.PostPara(r, "name")
	quota, err := utils.PostInt(r, "quota")
	if err != nil {
		quota = 0
	}
	if err := backupManager.SetVaultPeer(id, name, int64(quota)); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

func handleBackupVaultRevoke(w http.ResponseWriter, r *http.Request) {
	if _, ok := backupUser(w, r, true); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	del, _ := utils.PostPara(r, "delete")
	if err := backupManager.RevokeVaultPeer(id, del == "true"); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// handleBackupRemotePair pairs this server with another server's vault
// from an invite. A failure comes back as a test result, which may name a
// certificate to trust; the same request with certPin set then pairs.
func handleBackupRemotePair(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	invite, err := utils.PostPara(r, "invite")
	if err != nil || strings.TrimSpace(invite) == "" {
		utils.SendErrorResponse(w, "paste the invite from the other server")
		return
	}
	rm, _, err := readBackupRemote(r, userinfo)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	rm.Owner = userinfo.Username
	certPin := ""
	if rm.Vault != nil {
		certPin = rm.Vault.CertPin
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	v, test := backupManager.PairVault(ctx, rm, invite, certPin)
	if !test.OK {
		sendBackupJSON(w, test)
		return
	}
	sendBackupJSON(w, map[string]interface{}{"ok": true, "remote": v})
}

// backupVaultInput reads the vault part of a remote from the web app: only
// a certificate to trust can change.
func backupVaultInput(kind, certPin string) *peer.Link {
	if kind != backupmgr.KindVault {
		return nil
	}
	return &peer.Link{CertPin: certPin}
}

// errVaultAdd: vaults are added with an invite, not an address.
var errVaultAdd = errors.New("a vault is added with an invite from the other server")
