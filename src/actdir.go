package main

import (
	"errors"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"time"

	"imuslab.com/arozos/mod/auth/actdir"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/utils"
)

/*
	actdir.go

	Connects mod/auth/actdir to the accounts of this server: the
	directory server that offers them over LDAP, and the membership in the
	directory of another ArozOS. Everything is set up on its page in System
	Settings > Security, where people know it as actdir.ProductName.
*/

// actDirManager is nil when it could not start.
var actDirManager *actdir.Manager

// ActDirInit runs before the file servers, whose sign-ins it may decide.
func ActDirInit() {
	m, err := actdir.New(actdir.Option{
		Accounts: actDirAccounts{},
		Database: sysdb,
		Folder:   filepath.Join("system", "actdir"),
		HostName: *host_name,
		AllowIP: func(ip string) bool {
			allowed, _ := authAgent.ValidateLoginIpAccess(ip)
			return allowed
		},
		LogSignIn: func(username, ip string, ok bool) {
			authAgent.Logger.LogAuthByRequestInfo(username, ip, time.Now().Unix(), ok, "ldap")
		},
		ClusterOrigin: func() string {
			//The cluster starts later than this
			if clusterIdentity == nil || clusterManager == nil {
				return ""
			}
			origin, self := clusterIdentity.Origin()
			if origin == "" || self {
				return ""
			}
			return clusterManager.NodeName(origin)
		},
		CurrentUser: func(w http.ResponseWriter, r *http.Request) string {
			username, _ := authAgent.GetUserName(w, r)
			return username
		},
	})
	if err != nil {
		systemWideLogger.PrintAndLog(actdir.ProductName, actdir.ProductName+" is not available", err)
		return
	}
	actDirManager = m

	authAgent.DirectoryAuth = m.SignIn
	authAgent.DirectoryPassword = m.ChangePassword
	authAgent.ManagedByDirectory = m.Managed
	authAgent.OnUserRemoved = m.AccountRemoved
	authAgent.OnPasswordChanged = func(username, passwordHash string) {
		clusterNotifyPasswordChanged(username, passwordHash)
		m.PasswordChanged(username)
	}

	registerSetting(settingModule{
		Name:         actdir.ProductName,
		Desc:         "Use the same accounts on several servers and apps",
		IconPath:     "SystemAO/advance/img/small_icon.png",
		Group:        "Security",
		StartDir:     "SystemAO/advance/actdir.html",
		RequireAdmin: true,
	})
	adminRouter := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  "System Setting",
		AdminOnly:   true,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	for route, handler := range m.Routes() {
		adminRouter.HandleFunc("/system/actdir/"+route, func(w http.ResponseWriter, r *http.Request) {
			if !actdir.ReadOnlyRoute(route) {
				if r.Method != http.MethodPost {
					utils.SendErrorResponse(w, "Use POST")
					return
				}
				if !CSRFTokenManager.HandleTokenValidation(w, r) {
					utils.SendErrorResponse(w, "Invalid CSRF token")
					return
				}
			}
			handler(w, r)
		})
	}
}

// ActDirShutdown ends the connections of apps and other servers.
func ActDirShutdown() {
	if actDirManager != nil {
		actDirManager.Close()
	}
}

// actDirAccounts are the accounts of this server.
type actDirAccounts struct{}

func (actDirAccounts) ListUsers() []string             { return authAgent.ListUsers() }
func (actDirAccounts) UserExists(username string) bool { return authAgent.UserExists(username) }
func (actDirAccounts) CheckPassword(username, password string) bool {
	return authAgent.CheckPassword(username, password, nil) == nil
}
func (actDirAccounts) ChangePassword(username, password string) error {
	return authAgent.ChangePassword(username, password)
}

func (actDirAccounts) Email(username string) string {
	email := ""
	sysdb.Read("register", "user/email/"+username, &email)
	return email
}

func (actDirAccounts) Groups(username string) []string {
	groups, _ := authAgent.GetUserGroups(username)
	return groups
}

func (actDirAccounts) ListGroups() []actdir.Group {
	list := []actdir.Group{}
	for _, g := range permissionHandler.PermissionGroups {
		list = append(list, actdir.Group{Name: g.Name, Admin: g.IsAdmin})
	}
	return list
}

func (actDirAccounts) PasswordHash(username string) string {
	hash, _ := authAgent.GetPasswordHash(username)
	return hash
}
func (actDirAccounts) SetPasswordHash(username, hash string) error {
	return authAgent.SetPasswordHash(username, hash)
}

func (actDirAccounts) SetGroups(username string, groups []string) error {
	if err := authAgent.SetUserGroups(username, groups); err != nil {
		return err
	}
	//Drives and quota follow the groups
	driveAccessChanged()
	return nil
}

func (actDirAccounts) DeleteUser(username string) error {
	userinfo, err := userHandler.GetUserInfoFromUsername(username)
	if err != nil {
		return err
	}
	userinfo.RemoveUser()
	system_fs_removeUserPreferences(username)
	if authAgent.UserExists(username) {
		return errors.New("the account could not be removed")
	}
	return nil
}

// HasFiles looks for files an earlier account of this name left on a drive
// with a folder per user. Such a folder alone means nothing.
func (actDirAccounts) HasFiles(username string) bool {
	for _, fsh := range GetAllLoadedFsh() {
		if fsh.Closed || fsh.FileSystemAbstraction == nil || !arozfs.HasUserFolders(fsh.Hierarchy) {
			continue
		}
		if actDirFolderHasFiles(fsh, username) {
			return true
		}
	}
	return false
}

func actDirFolderHasFiles(fsh *filesystem.FileSystemHandler, username string) bool {
	root, err := fsh.FileSystemAbstraction.VirtualPathToRealPath("/", username)
	if err != nil || path.Base(filepath.ToSlash(root)) != username || !fsh.FileSystemAbstraction.FileExists(root) {
		return false
	}
	found := false
	fsh.FileSystemAbstraction.Walk(root, func(_ string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if !info.IsDir() {
			found = true
			return filepath.SkipAll
		}
		return nil
	})
	return found
}

// managedByDirectory reports whether the directory this server is joined to
// decides about an account, which then cannot be changed here.
func managedByDirectory(username string) bool {
	return authAgent.ManagedByDirectory != nil && authAgent.ManagedByDirectory(username)
}
