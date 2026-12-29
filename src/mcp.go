package main

import (
	"net/http"
	"path/filepath"

	"imuslab.com/arozos/mod/aiservers/mcp"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/utils"
)

/*
	MCP servers

	MCP (Model Context Protocol) servers give an AI model more tools. System
	Settings > AI Integration > MCP Servers keeps the list: administrators add
	global servers for everybody, and every user can add private ones and
	switch each server on or off for themselves. The AGI libraries "mcp" and
	"llm" and the Agents app use them.

	  GET  /system/mcp/list    - servers of the user
	  POST /system/mcp/save    - add or change a server
	  POST /system/mcp/remove  - remove a server
	  POST /system/mcp/enable  - switch a server on or off for oneself
	  POST /system/mcp/test    - sign on to a server and list its tools

	The bodies are JSON, see mod/aiservers/mcp/http.go.
*/

var mcpManager *mcp.Manager

// MCPInit opens the list of MCP servers. It runs before AGIInit, so that
// scripts can use them.
func MCPInit() {
	manager, err := mcp.NewManager(mcp.Options{
		Database: sysdb,
		Table:    "mcp",
		KeyDir:   filepath.Join("./system", "mcp"),
		Version:  build_version,
		IsAdmin: func(username string) bool {
			userinfo, err := userHandler.GetUserInfoFromUsername(username)
			return err == nil && userinfo.IsAdmin()
		},
	})
	if err != nil {
		systemWideLogger.PrintAndLog("MCP", "MCP servers are not available", err)
		return
	}
	mcpManager = manager

	//The keys of a removed user must not wait for the next account of that name
	removed := authAgent.OnUserRemoved
	authAgent.OnUserRemoved = func(username string) {
		if removed != nil {
			removed(username)
		}
		if err := mcpManager.Forget(username); err != nil {
			systemWideLogger.PrintAndLog("MCP", "Could not remove the MCP servers of "+username, err)
		}
	}
}

// MCPSettingInit registers the settings page and its endpoints.
func MCPSettingInit() {
	if mcpManager == nil {
		return
	}
	registerSetting(settingModule{
		Name:         "MCP Servers",
		Desc:         "Give the AI model the tools of MCP servers, for yourself or for everyone",
		IconPath:     "SystemAO/system_setting/img/mcp.svg",
		Group:        "AInteg",
		StartDir:     "SystemAO/advance/mcpservers.html",
		RequireAdmin: false,
	})

	//For users who have a use for the servers (mayUseMCP), as the test connects
	//to an address they type in. The manager itself keeps global servers to
	//administrators and private ones to their owner
	router := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  "",
		AdminOnly:   false,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	username := func(w http.ResponseWriter, r *http.Request) (string, error) {
		userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
		if err != nil {
			return "", err
		}
		return userinfo.Username, nil
	}
	for endpoint, handler := range map[string]http.HandlerFunc{
		"/system/mcp/list":   mcpManager.HandleList(username),
		"/system/mcp/save":   mcpManager.HandleSave(username),
		"/system/mcp/remove": mcpManager.HandleRemove(username),
		"/system/mcp/enable": mcpManager.HandleEnable(username),
		"/system/mcp/test":   mcpManager.HandleTest(username),
	} {
		router.HandleFunc(endpoint, func(w http.ResponseWriter, r *http.Request) {
			userinfo, err := userHandler.GetUserInfoFromRequest(w, r)
			if err != nil || !mayUseMCP(userinfo.GetModuleAccessPermission) {
				utils.SendErrorResponse(w, "Permission Denied")
				return
			}
			handler(w, r)
		})
	}
}

// mayUseMCP reports whether a user has a use for MCP servers: they may open the
// Agents app, which sends them to the settings page, or System Settings itself.
// The page alone is no sign of it, every signed in user can load that
func mayUseMCP(mayOpen func(module string) bool) bool {
	return mayOpen("Agents") || mayOpen("System Setting")
}
