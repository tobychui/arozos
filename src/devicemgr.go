package main

/*
	Device Manager

	The back end of the Device Manager WebApp (web/Device Manager): the
	hardware of the host as a tree, read by mod/info/hwdev. It only looks, no
	device is ever changed.

	  GET /system/devicemgr/list      every device, and the revision of the list
	  GET /system/devicemgr/revision  changes when something was plugged in

	Serial numbers and addresses are in there, so it is in a group that needs a
	grant: administrators have it, others only when their permission group names
	it. Not on systems hwdev cannot read, nor with
	-enable_hwman=false.
*/

import (
	"net/http"
	"runtime"

	"imuslab.com/arozos/mod/info/hwdev"
	module "imuslab.com/arozos/mod/modules"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/utils"
)

const deviceManagerModule = "Device Manager"

func DeviceManagerInit() {
	if !deviceManagerAvailable(runtime.GOOS, *allow_hardware_management) {
		return
	}
	devices := hwdev.New()
	router := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  deviceManagerModule,
		AdminOnly:   false,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	enabled := func(w http.ResponseWriter) bool {
		if moduleHandler.IsModuleDisabled(deviceManagerModule) {
			utils.SendErrorResponse(w, "The Device Manager is switched off")
			return false
		}
		return true
	}
	router.HandleFunc("/system/devicemgr/list", func(w http.ResponseWriter, r *http.Request) {
		if !enabled(w) {
			return
		}
		list, revision, err := devices.List()
		if err != nil {
			systemWideLogger.PrintAndLog("Device Manager", "Unable to list the devices of this host", err)
			utils.SendErrorResponse(w, "Cannot read the devices of this host: "+err.Error())
			return
		}
		sendCompressedJSON(w, r, struct {
			Revision string          `json:"revision"`
			HostOS   string          `json:"hostOS"`
			Devices  []*hwdev.Device `json:"devices"`
		}{revision, runtime.GOOS, list})
	})
	router.HandleFunc("/system/devicemgr/revision", func(w http.ResponseWriter, r *http.Request) {
		if enabled(w) {
			sendCompressedJSON(w, r, map[string]string{"revision": devices.Revision()})
		}
	})
	//Registered here and not by an init.agi, as it depends on the host. Unlike
	//the Task Manager it is not open to every user: serial numbers are in the
	//list, so a permission group has to be granted it.
	moduleHandler.RegisterModule(module.ModuleInfo{
		Name:        deviceManagerModule,
		Desc:        "See the hardware of this server and what it is connected to",
		Group:       module.GroupInternals,
		IconPath:    "Device Manager/img/module_icon.svg",
		Version:     "1.0",
		StartDir:    "Device Manager/index.html",
		SupportFW:   true,
		LaunchFWDir: "Device Manager/index.html",
		InitFWSize:  []int{1000, 680},
		SupportEmb:  false,
	})
}

// deviceManagerAvailable tells if this server can and may show its hardware
func deviceManagerAvailable(goos string, allowed bool) bool {
	return allowed && (goos == "windows" || goos == "linux" || goos == "darwin")
}
