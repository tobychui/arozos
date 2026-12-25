package main

/*
	appstore.go

	Top-level wiring for the app store of Container Apps: administrators browse
	the Docker apps of CasaOS compatible stores (mod/appstore) in the Store tab
	of the Container Apps web app.

	The endpoints are always registered, but only do something on a host with a
	usable Docker and its compose plugin. App lists are updated by hand unless
	an administrator turned on the nightly update, in the store itself or in
	System Settings > Containers > Docker Engine.
*/

import (
	"net/http"
	"runtime"
	"sync"

	"imuslab.com/arozos/mod/appstore"
	prout "imuslab.com/arozos/mod/prouter"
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

	//Does nothing unless an administrator turned it on
	nightlyManager.RegisterNightlyTask(manager.NightlyRefresh)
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
