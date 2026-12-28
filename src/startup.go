package main

/*
	System Startup Script for ArOZ Online System
	author: tobychui
*/

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	db "imuslab.com/arozos/mod/database"
	"imuslab.com/arozos/mod/filesystem"
	fs "imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/info/logger"
)

// vendorInfo holds optional vendor overrides loaded from vendor_info.json.
type vendorInfo struct {
	Vendor    string `json:"vendor"`
	VendorURL string `json:"url"`
	Model     string `json:"model"`
	ModelDesc string `json:"desc"`
}

// loadVendorInfo reads vendor_info.json from vendorResRoot and overrides the
// deviceVendor / deviceVendorURL / deviceModel / deviceModelDesc globals when
// the file is present and valid.  Missing fields are left at their defaults.
func loadVendorInfo() {
	vendorInfoPath := filepath.Join(vendorResRoot, "vendor_info.json")
	if !fs.FileExists(vendorInfoPath) {
		return
	}
	content, err := os.ReadFile(vendorInfoPath)
	if err != nil {
		logger.PrintAndLog("Vendor", "Failed to read vendor_info.json", err)
		return
	}
	var info vendorInfo
	if err := json.Unmarshal(content, &info); err != nil {
		logger.PrintAndLog("Vendor", "Failed to parse vendor_info.json", err)
		return
	}
	if info.Vendor != "" {
		deviceVendor = info.Vendor
	}
	if info.VendorURL != "" {
		deviceVendorURL = info.VendorURL
	}
	if info.Model != "" {
		deviceModel = info.Model
	}
	if info.ModelDesc != "" {
		deviceModelDesc = info.ModelDesc
	}
	logger.PrintAndLog("Vendor", "Vendor info loaded from "+vendorInfoPath, nil)
}

func RunStartup() {
	systemWideLogger, _ = logger.NewLogger("system", "system/logs/system/", true)
	logger.SetDefaultLogger(systemWideLogger)
	loadVendorInfo()
	//1. Initiate the main system database

	//Check if system or web both not exists and web.tar.gz exists. Unzip it for the user
	if (!fs.FileExists("system/") || !fs.FileExists("web/")) && fs.FileExists("./web.tar.gz") {
		systemWideLogger.PrintAndLog("System", "[Update] Unzipping system critical files from archive", nil)
		extErr := filesystem.ExtractTarGzipFile("./web.tar.gz", "./")
		if extErr != nil {
			//Extract failed
			fmt.Println("▒▒ ERROR: UNABLE TO EXTRACT CRITICAL SYSTEM FOLDERS ▒▒")
			fmt.Println(extErr)
			panic("Unable to extract content from web.tar.gz to fix the missing system / web folder. Please unzip the web.tar.gz manually.")
		}

		//Extract success
		extErr = os.Remove("./web.tar.gz")
		if extErr != nil {
			systemWideLogger.PrintAndLog("Update", "Unable to remove web.tar.gz: "+extErr.Error(), extErr)
		}
	}

	if !fs.FileExists("system/") {
		fmt.Println("▒▒ ERROR: SYSTEM FOLDER NOT FOUND ▒▒")
		panic("This error occurs because the system folder is missing. Please follow the installation guide and don't just download a binary and run it.")
	}

	if !fs.FileExists("web/") {
		fmt.Println("▒▒ ERROR: WEB FOLDER NOT FOUND ▒▒")
		panic("This error occurs because the web folder is missing. Please follow the installation guide and don't just download a binary and run it.")
	}

	dbconn, err := db.NewDatabase("system/ao.db", false)
	if err != nil {
		panic(err)
	}
	sysdb = dbconn
	StartupFlagsRestore() //Restore saved startup parameters before any service reads them, see startup.flags.go

	//2. Initiate the auth Agent
	AuthInit() //See auth.go

	//3. Start Permission Management Module
	permissionNewHandler() //See permission.go

	//4. Mount and create the storage system base
	RAIDServiceInit() //See disk.go, this must run before Storage Init
	StorageInit()     //See storage.go

	//5. Startup user and permission sytem
	UserSystemInit()       //See user.go
	permissionInit()       //Register permission interface after user
	RegisterSystemInit()   //See register.go
	GroupStoragePoolInit() //Register permission groups's storage pool, require permissionInit()
	DriveAccessInit()      //Open the drive access lists, require all storage pools to be loaded

	//6. Start Modules and Package Manager
	ModuleServiceInit() //Module Handler
	PackagManagerInit() //Start APT service agent

	//7. Kickstart the File System and Desktop
	NightlyTasksInit() //Start Nightly task scheduler
	FileSystemInit()   //Start FileSystem
	DesktopInit()      //Start Desktop
	LocaleInit()       //System locale files (./system/locale) and the system font library

	//8 Start AGI and Subservice modules (Must start after module)
	SharedSpaceInit()  //Shared collaboration space manager, must start before MeetRoom and AGI
	MeetRoomInit()     //MeetRoom video conferencing signaling backend, before AGI so the meetroom lib can bind
	notificationInit() //Notification system core + agents, must start before AGI so the notification lib can bind
	OCREngineInit()    //Text recognition engine, before AGI so the ocr lib can bind
	DownloaderInit()   //Download manager (Web Downloader), before AGI so the downloader lib can bind
	BackupCenterInit() //Backup Center jobs and scheduler (mod/backup/manager), after the drives are mounted
	MCPInit()          //MCP servers for the AI model, before AGI so the mcp and llm libs can bind
	AGIInit()          //ArOZ Javascript Gateway Interface, must start after fs
	SchedulerInit()    //Start System Scheudler
	SubserviceInit()   //Subservice Handler
	ArozcastInit()     //Arozcast remote projection pub/sub relay

	//9. Initiate System Settings Handlers
	SystemSettingInit()       //Start System Setting Core
	DiskQuotaInit()           //Disk Quota Management
	DiskServiceInit()         //Start Disk Services
	DeviceServiceInit()       //Client Device Management
	SystemIDInit()            //System UUID Manager
	SystemInfoInit()          //System Information UI
	AuthSettingsInit()        //Authentication Settings Handler, must be start after user Handler
	AdvanceSettingInit()      //System Advance Settings
	AIModelSettingInit()      //AI Model (OpenAI / Anthropic) config, pricing, quota & usage metrics
	MCPSettingInit()          //MCP servers page, for every user
	CNNInferenceSettingInit() //cnnaio vision-inference server config & connectivity test
	OCRSettingInit()          //Text recognition languages (download / upload) & test reading
	DockerServiceInit()       //Docker container/image/compose management, only if Docker detected on host
	AppProxyInit()            //Container apps reverse proxy (/app/<slug>/ and app hostnames), after Docker
	AppStoreInit()            //App store of Container Apps, after Docker
	AGIRuntimeManagerInit()   //AGI VM lifecycle monitor (Developer Options tab)
	TaskManagerInit()         //Task Manager WebApp: host load, AGI scripts and host processes
	DeviceManagerInit()       //Device Manager WebApp: hardware tree of the host (Windows, Linux and macOS)
	NotificationSettingInit() //Notification agents config + per-user preferences + desktop delivery endpoints
	StartupFlagsInit()        //System BootFlag settibg
	HardwarePowerInit()       //Start host power manager
	RegisterStorageSettings() //Storage Settings

	//10. Startup network services and schedule services
	CalDAVInit()         //CalDAV calendar sync server (iOS bidirectional sync)
	NetworkServiceInit() //Initalize network serves (ssdp / mdns etc)
	WiFiInit()           //Inialize WiFi management module

	//ARSM Moved to scheduler, remote support is rewrite pending
	//ArsmInit() //Inialize ArOZ Remote Support & Management Framework

	//11. Other stuffs
	util_init()
	system_resetpw_init()
	mediaServer_init()
	security_init()
	storageHeartbeatTickerInit()
	OAuthInit()  //Oauth system init
	ldapInit()   //LDAP system init
	ActDirInit() //Accounts shared between servers over LDAP, before the file servers
	IMEInit()    //Input methods of the desktop and Drive, after ArozAD as both hear of removed accounts

	//Start High Level Services that requires full arozos architectures
	FileServerInit()
	//FTPServerInit() //Start FTP Server Endpoints
	//WebDAVInit()    //Start WebDAV Endpoint
	ClusterInit() //Start Cluster Services

	ModuleInstallerInit() //Start Module Installer
	SetupWizardInit()     //First run Setup endpoints, after storage, users and file servers

	//Finally
	moduleHandler.ModuleSortList() //Sort the system module list

}
