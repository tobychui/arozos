package agi

import (
	"errors"

	"imuslab.com/arozos/mod/agi/static"
	apt "imuslab.com/arozos/mod/apt"
	"imuslab.com/arozos/mod/info/logger"
)

/*
	AGI Module Manager

	This interface handles the agi function module registartions
	and make sure the structures of all modules fits the pre-defined
	interface to be used by ArozOS Core system
*/

// Lib interface, require vm, user, target system file handler and the vpath of the running script
// This interface is called during injection (in user's term, require / import)
// When called, the required agi function module will be injected into the virtual machine
// which provide the function required for the vm code to interact with the real-systems
type AgiLibInjectionIntergface func(*static.AgiLibInjectionPayload)

type AgiLibInterface interface {
	GetLibraryID() string                         //Get the module unique name for import
	GetInjectFunction() AgiLibInjectionIntergface //Get the module injection point
}

// Register a library's identification name and its injection interface to the VM environment
func (g *Gateway) RegisterLib(libname string, entryPoint AgiLibInjectionIntergface) error {
	_, ok := g.LoadedAGILibrary[libname]
	if ok {
		//This lib already registered. Return error
		return errors.New("This library name already registered")
	} else {
		g.LoadedAGILibrary[libname] = entryPoint
	}
	return nil
}

/*
	AGI Library Register List

	Add more library here if required
*/

func (g *Gateway) LoadAllFunctionalModules() {
	g.ImageLibRegister()
	g.FileLibRegister()
	g.HTTPLibRegister()
	g.ShareLibRegister()
	g.AppdataLibRegister()
	g.SysinfoLibRegister()
	g.AudioLibRegister()
	g.ZipLibRegister()
	g.LLMLibRegister()
	g.CNNLibRegister()
	g.SQLiteLibRegister()
	g.OfficeLibRegister()

	//Shared collaboration spaces + MeetRoom control, only when the host
	//system wired the managers in (see src/agi.go)
	if g.Option.SharedSpaceManager != nil {
		g.SharedSpaceLibRegister()
	}
	if g.Option.MeetRoomManager != nil {
		g.MeetRoomLibRegister()
	}
	if g.Option.NotificationSender != nil {
		g.NotificationLibRegister()
	}
	if g.Option.GitManager != nil {
		g.GitLibRegister()
	}
	if g.Option.EmailManager != nil {
		g.EmailLibRegister()
	}
	if g.Option.BackupProvider != nil {
		g.BackupLibRegister()
	}
	if g.Option.DownloadManager != nil {
		g.DownloaderLibRegister()
	}
	if g.Option.ClusterProvider != nil {
		g.ClusterLibRegister()
	}
	if g.Option.MCPManager != nil {
		g.MCPLibRegister()
	}
	if g.Option.OCREngine != nil {
		g.OCRLibRegister()
	}

	//Only register ffmpeg lib if host OS have ffmpeg installed
	ffmpegExists, _ := apt.PackageExists("ffmpeg")
	if ffmpegExists {
		g.FFmpegLibRegister()
	} else {
		logger.PrintAndLog("Agi", "[AGI] ffmpeg not installed on host OS. Bypassing module.", nil)
	}

}
