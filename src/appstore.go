package main

/*
	appstore.go

	Top-level wiring for the app store of Container Apps: administrators browse
	and install the Docker apps of CasaOS compatible stores (mod/appstore) in the
	Store tab of the Container Apps web app.

	An installed app is a compose stack of Docker Manager plus an entry in
	Container Apps, which opens it at its own port until an administrator
	chooses another way.

	The endpoints are always registered, but only do something on a host with a
	usable Docker and its compose plugin. App lists are updated by hand unless
	an administrator turned on the nightly update, in the store itself or in
	System Settings > Containers > Docker Engine.
*/

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"

	"imuslab.com/arozos/mod/appproxy"
	"imuslab.com/arozos/mod/appstore"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/time/timezone"
	"imuslab.com/arozos/mod/utils"
)

var appStoreManager *appstore.Manager

func AppStoreInit() {
	manager, err := appstore.NewManager(appstore.Options{
		Store:   sysdb,
		DataDir: "./system/cache/appstore",
		Available: func() bool {
			return dockerManager != nil && dockerManager.ComposeAvailable()
		},
		Architecture: dockerEngineArchitecture(func() string {
			if dockerManager == nil {
				return ""
			}
			return dockerManager.GetEngineStatus().Arch
		}),
		ValidateToken: func(w http.ResponseWriter, r *http.Request) bool {
			return CSRFTokenManager.HandleTokenValidation(w, r)
		},
		Engine:            appStoreEngine{},
		DefaultDataFolder: absolutePath(filepath.Join(*root_directory, "containers")),
		Drives:            appStoreDrives,
		HostPath:          appStoreHostPath,
		User: func(w http.ResponseWriter, r *http.Request) string {
			username, _ := authAgent.GetUserName(w, r)
			return username
		},
		TimeZone: timezone.Local,
		ReservedPorts: func() map[int]string {
			return map[int]string{*listen_port: "ArozOS", *tls_listen_port: "ArozOS"}
		},
		Publish:   publishStoreApp,
		Unpublish: unpublishStack,
		Published: func(stack string) string {
			if appProxyManager != nil {
				if slugs := appProxyManager.StackApps(stack); len(slugs) > 0 {
					return slugs[0]
				}
			}
			return ""
		},
		Log: func(message string, err error) {
			systemWideLogger.PrintAndLog("AppStore", message, err)
		},
	})
	if err != nil {
		systemWideLogger.PrintAndLog("AppStore", "Unable to start the app store", err)
		return
	}
	appStoreManager = manager

	adminRouter := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  "",
		AdminOnly:   true,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	adminRouter.HandleFunc("/system/appstore/info", manager.HandleInfo)
	adminRouter.HandleFunc("/system/appstore/apps", manager.HandleApps)
	adminRouter.HandleFunc("/system/appstore/app", manager.HandleApp)
	adminRouter.HandleFunc("/system/appstore/image", manager.HandleImage)
	adminRouter.HandleFunc("/system/appstore/sources/add", manager.HandleSourceAdd)
	adminRouter.HandleFunc("/system/appstore/sources/remove", manager.HandleSourceRemove)
	adminRouter.HandleFunc("/system/appstore/sources/enable", manager.HandleSourceEnable)
	adminRouter.HandleFunc("/system/appstore/sources/refresh", manager.HandleSourceRefresh)
	adminRouter.HandleFunc("/system/appstore/settings", manager.HandleSettings)
	adminRouter.HandleFunc("/system/appstore/plan", manager.HandlePlan)
	adminRouter.HandleFunc("/system/appstore/preview", manager.HandlePreview)
	adminRouter.HandleFunc("/system/appstore/install", manager.HandleInstall)
	adminRouter.HandleFunc("/system/appstore/uninstall", manager.HandleUninstall)
	adminRouter.HandleFunc("/system/appstore/installed", manager.HandleInstalled)
	adminRouter.HandleFunc("/system/appstore/jobs", manager.HandleJobs)
	adminRouter.HandleFunc("/system/appstore/job", manager.HandleJob)
	adminRouter.HandleFunc("/system/appstore/jobs/cancel", manager.HandleJobCancel)
	adminRouter.HandleFunc("/system/appstore/jobs/dismiss", manager.HandleJobDismiss)
	adminRouter.HandleFunc("/system/appstore/hostpath", manager.HandleHostPath)

	//Does nothing unless an administrator turned it on
	nightlyManager.RegisterNightlyTask(manager.NightlyRefresh)

	//Icons may have to be downloaded, which must not hold up the start
	go manager.ResumeInstalls()
}

// absolutePath makes a path absolute, as Docker needs it
func absolutePath(path string) string {
	if absolute, err := filepath.Abs(path); err == nil {
		return absolute
	}
	return path
}

// appStoreDrives returns the folders of the local drives. A drive that is the
// whole file system says nothing about what is safe to hand to an app
func appStoreDrives() []string {
	folders := []string{}
	for _, fsh := range GetAllLoadedFsh() {
		if fsh.Closed || !fsh.IsLocalDrive() {
			continue
		}
		if folder := absolutePath(fsh.Path); folder != filepath.Dir(folder) {
			folders = append(folders, folder)
		}
	}
	return folders
}

// appStoreHostPath returns the folder behind a virtual path, for a container.
// Only a folder on a disk of this host has one
func appStoreHostPath(w http.ResponseWriter, r *http.Request, virtualPath string) (string, error) {
	userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		return "", err
	}
	if !userinfo.CanRead(virtualPath) {
		return "", errors.New("Permission Denied")
	}
	fsh, subpath, err := GetFSHandlerSubpathFromVpath(virtualPath)
	if err != nil {
		return "", err
	}
	if !fsh.IsLocalDrive() {
		return "", errors.New("Containers can only use folders on a local drive")
	}
	realPath, err := fsh.FileSystemAbstraction.VirtualPathToRealPath(subpath, userinfo.Username)
	if err != nil {
		return "", err
	}
	return absolutePath(realPath), nil
}

// publishStoreApp adds an installed app to Container Apps
func publishStoreApp(app appstore.Listing) error {
	if appProxyManager == nil {
		return errors.New("Container Apps is not available")
	}
	slug := appProxyManager.FreeSlug(app.Title)
	icon := ""
	if contentType := appstore.ImageType(app.Icon); contentType != "" {
		icon, _ = appProxyManager.SaveIcon(slug, contentType, app.Icon)
	}
	name := []rune(app.Title)
	for len(string(name)) > 64 {
		name = name[:len(name)-1]
	}
	_, err := appProxyManager.Save(appproxy.Endpoint{
		Slug:          slug,
		Name:          string(name),
		Icon:          icon,
		Image:         app.Image,
		Stack:         app.Stack,
		Target:        "127.0.0.1:" + strconv.Itoa(app.Web.Port),
		TargetTLS:     app.Web.Secure,
		SkipTLSVerify: app.Web.Secure,
		StartPath:     app.Web.Path,
		Mode:          appproxy.ModeDirect,
		RequireLogin:  true,
		AllowedGroups: app.Groups,
	}, true, app.User, "")
	return err
}

// unpublishStack removes the apps of a compose stack from Container Apps
func unpublishStack(stack string) {
	if appProxyManager == nil {
		return
	}
	for _, slug := range appProxyManager.StackApps(stack) {
		if err := appProxyManager.Delete(slug); err != nil {
			systemWideLogger.PrintAndLog("AppStore", "Unable to remove "+slug+" from Container Apps", err)
		}
	}
}

// appStoreEngine runs store apps with the compose stacks of Docker Manager. The
// store only uses it while its Available says so
type appStoreEngine struct{}

func (appStoreEngine) Containers() ([]appstore.Container, error) {
	uses, err := dockerManager.ContainerUses()
	results := make([]appstore.Container, 0, len(uses))
	for _, use := range uses {
		results = append(results, appstore.Container(use))
	}
	return results, err
}

func (appStoreEngine) Volumes() ([]string, error) {
	return dockerManager.VolumeNames()
}

func (appStoreEngine) Stacks() ([]string, error) {
	return dockerManager.StackNames()
}

func (appStoreEngine) StackFile(name string) (string, error) {
	return dockerManager.GetStackYAML(name)
}

func (appStoreEngine) StackFolder(name string) string {
	return dockerManager.StackFolder(name)
}

func (appStoreEngine) Check(name string, content string) (string, error) {
	result, err := dockerManager.ResolveCompose(name, content)
	return string(result), err
}

func (appStoreEngine) Save(name string, content string) error {
	return dockerManager.SaveStack(name, content)
}

func (appStoreEngine) Pull(ctx context.Context, name string, output func(string)) error {
	return dockerManager.PullStack(ctx, name, output)
}

func (appStoreEngine) Start(ctx context.Context, name string, output func(string)) error {
	return dockerManager.StartStack(ctx, name, output)
}

func (appStoreEngine) Stop(ctx context.Context, name string, volumes bool, output func(string)) error {
	return dockerManager.StopStack(ctx, name, volumes, output)
}

func (appStoreEngine) Logs(name string, lines int) string {
	text, _ := dockerManager.StackLogs(name, strconv.Itoa(lines))
	return text
}

func (appStoreEngine) Remove(name string) error {
	return dockerManager.DeleteStack(name)
}

// dockerEngineArchitecture asks the engine for its architecture until it
// answers once, as every question starts the Docker CLI. Until then the
// architecture of this host stands in, which only differs for remote engines
func dockerEngineArchitecture(ask func() string) func() string {
	var mu sync.Mutex
	known := ""
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		if known == "" {
			known = ask()
		}
		if known == "" {
			return runtime.GOARCH
		}
		return known
	}
}
