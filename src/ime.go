package main

import (
	"encoding/json"
	"net/http"
	"strings"

	"imuslab.com/arozos/mod/ime"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	Input methods

	Which input methods a user turned on for the web desktop and Drive, the
	hotkey, their options and the words they learned. The input methods are web
	apps of the group IME and run in the browser, see web/script/ime/README.md.

	  GET  /system/ime/config           - input methods there are, and the user's preference
	  POST /system/ime/config           - save the preference (JSON body)
	  GET  /system/ime/learned?ime=<id> - words the user picked before
	  POST /system/ime/learned?ime=<id> - replace them (JSON body, {} clears)
*/

// Largest body of a request, enough for a full list of learned words
const imeMaxBody = 1 << 20

var imeManager *ime.Manager

func IMEInit() {
	manager, err := ime.NewManager(sysdb, "ime", "./web")
	if err != nil {
		systemWideLogger.PrintAndLog("IME", "Input methods are not available", err)
		return
	}
	imeManager = manager

	//Every signed in user types, also those whose workspace is Drive and who
	//have no permission for the Desktop module
	router := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  "",
		AdminOnly:   false,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	router.HandleFunc("/system/ime/config", handleIMEConfig)
	router.HandleFunc("/system/ime/learned", handleIMELearned)

	//What somebody typed must not wait for the next account of that name
	removed := authAgent.OnUserRemoved
	authAgent.OnUserRemoved = func(username string) {
		if removed != nil {
			removed(username)
		}
		if err := imeManager.Forget(username); err != nil {
			systemWideLogger.PrintAndLog("IME", "Could not remove the input method settings of "+username, err)
		}
	}
}

// imeMethodsOf lists the input methods a user may open
func imeMethodsOf(userinfo *user.User) []ime.Method {
	modules := []ime.Module{}
	for _, module := range moduleHandler.LoadedModule {
		if strings.EqualFold(module.Group, ime.Group) && userinfo.GetModuleAccessPermission(module.Name) {
			modules = append(modules, ime.Module{Name: module.Name, Folder: module.SourceFolder, Version: module.Version, Icon: module.IconPath, Page: module.StartDir})
		}
	}
	return imeManager.Methods(modules)
}

func handleIMEConfig(w http.ResponseWriter, r *http.Request) {
	userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		utils.SendErrorResponse(w, "User not logged in")
		return
	}
	if r.Method == http.MethodPost {
		preference := ime.Preference{}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, imeMaxBody)).Decode(&preference); err != nil {
			utils.SendErrorResponse(w, "Invalid request")
			return
		}
		if err := imeManager.SetPreference(userinfo.Username, preference); err != nil {
			utils.SendErrorResponse(w, err.Error())
			return
		}
		utils.SendOK(w)
		return
	}
	js, _ := json.Marshal(struct {
		Methods    []ime.Method   `json:"methods"`
		Preference ime.Preference `json:"preference"`
	}{imeMethodsOf(userinfo), imeManager.Preference(userinfo.Username)})
	utils.SendJSONResponse(w, string(js))
}

func handleIMELearned(w http.ResponseWriter, r *http.Request) {
	userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		utils.SendErrorResponse(w, "User not logged in")
		return
	}
	id := r.URL.Query().Get("ime")
	if r.Method == http.MethodPost {
		words := map[string]int{}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, imeMaxBody)).Decode(&words); err != nil {
			utils.SendErrorResponse(w, "Invalid request")
			return
		}
		if err := imeManager.SetLearned(userinfo.Username, id, words); err != nil {
			utils.SendErrorResponse(w, err.Error())
			return
		}
		utils.SendOK(w)
		return
	}
	js, _ := json.Marshal(imeManager.Learned(userinfo.Username, id))
	utils.SendJSONResponse(w, string(js))
}
