package main

/*
	qemu.go

	Wiring of the VM Manager engine (mod/qemu, design in mod/qemu/PROPOSAL.md).
	On Linux x86_64 / ARM64 hosts the manager always starts, even without
	QEMU, so the readiness checklist can tell the admin what to install. All
	endpoints are admin-only; the ones that change something also need a CSRF
	token. -enable_vm=false turns the whole feature off.

	Running VMs are not stopped when ArozOS stops: they live in their own
	systemd scopes and are picked up again on the next start. Only when the
	host itself is shutting down (or the admin chose so on the VM Engine
	settings page) does ArozOS shut them down first.
*/

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"time"

	fs "imuslab.com/arozos/mod/filesystem"
	module "imuslab.com/arozos/mod/modules"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/qemu"
	"imuslab.com/arozos/mod/utils"
)

func QemuServiceInit() {
	if !*enable_vm || !qemu.PlatformSupported() {
		return
	}
	m, err := qemu.NewManager(qemu.Options{
		BaseDir:       "./system/vm",
		ResolveFile:   vmResolveFile,
		ResolveFolder: vmResolveFolder,
		ReservedPorts: vmReservedPorts,
		Username: func(w http.ResponseWriter, r *http.Request) (string, error) {
			u, err := userHandler.GetUserInfoFromRequest(w, r)
			if err != nil {
				return "", err
			}
			return u.Username, nil
		},
		CheckCSRF: func(w http.ResponseWriter, r *http.Request) bool {
			// security_init runs later in the start-up sequence, so look it up per request.
			return CSRFTokenManager != nil && CSRFTokenManager.HandleTokenValidation(w, r)
		},
	})
	if err != nil {
		systemWideLogger.PrintAndLog("VM", "VM manager unavailable", err)
		return
	}
	vmManager = m

	router := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  "VM Manager",
		AdminOnly:   true,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	router.HandleFunc("/system/vm/host/info", m.HandleHostInfo)
	router.HandleFunc("/system/vm/presets", m.HandlePresets)
	router.HandleFunc("/system/vm/iso/inspect", m.HandleISOInspect)
	router.HandleFunc("/system/vm/list", m.HandleList)
	router.HandleFunc("/system/vm/get", m.HandleGet)
	router.HandleFunc("/system/vm/create", m.HandleCreate)
	router.HandleFunc("/system/vm/update", m.HandleUpdate)
	router.HandleFunc("/system/vm/delete", m.HandleDelete)
	router.HandleFunc("/system/vm/power", m.HandlePower)
	router.HandleFunc("/system/vm/screenshot", m.HandleScreenshot)
	router.HandleFunc("/system/vm/console/vnc", m.HandleConsole)
	router.HandleFunc("/system/vm/log", m.HandleLog)
	router.HandleFunc("/system/vm/command", m.HandleCommand)
	router.HandleFunc("/system/vm/media", m.HandleMedia)
	router.HandleFunc("/system/vm/disk/add", m.HandleDiskAdd)
	router.HandleFunc("/system/vm/disk/resize", m.HandleDiskResize)
	router.HandleFunc("/system/vm/disk/remove", m.HandleDiskRemove)
	router.HandleFunc("/system/vm/disk/import", m.HandleDiskImport)
	router.HandleFunc("/system/vm/library/list", m.HandleLibraries)
	router.HandleFunc("/system/vm/library/add", m.HandleLibraryAdd)
	router.HandleFunc("/system/vm/library/remove", m.HandleLibraryRemove)
	router.HandleFunc("/system/vm/snapshot/list", m.HandleSnapshots)
	router.HandleFunc("/system/vm/snapshot/take", m.HandleSnapshotTake)
	router.HandleFunc("/system/vm/snapshot/restore", m.HandleSnapshotRestore)
	router.HandleFunc("/system/vm/snapshot/delete", m.HandleSnapshotDelete)
	router.HandleFunc("/system/vm/snapshot/discard", m.HandleDiscardState)
	router.HandleFunc("/system/vm/clone", m.HandleClone)
	router.HandleFunc("/system/vm/export", m.HandleExport)
	router.HandleFunc("/system/vm/import", m.HandleImport)
	router.HandleFunc("/system/vm/engine/settings", m.HandleEngineSettings)

	//The desktop app. Registered even when QEMU is missing, so the admin finds
	//the readiness checklist that says what to install. "Development" is not a
	//universal group: only admins (or groups granted it) see it, and every
	//endpoint above is admin-only regardless.
	moduleHandler.RegisterModule(module.ModuleInfo{
		Name:        "VM Manager",
		Desc:        "Run Linux and Windows virtual machines with QEMU",
		Group:       "Development",
		IconPath:    "VMManager/img/icon.svg",
		Version:     "1.0",
		StartDir:    "VMManager/index.html",
		SupportFW:   true,
		LaunchFWDir: "VMManager/index.html",
		InitFWSize:  []int{1180, 720},
		SupportEmb:  false,
	})

	//System Settings > Virtual Machines > VM Engine: readiness, engine
	//settings, VM libraries and driver discs.
	registerSetting(settingModule{
		Name:         "VM Engine",
		Desc:         "QEMU status, shutdown behaviour, memory reserve, VM libraries and driver discs",
		IconPath:     "SystemAO/vm/img/small_icon.svg",
		Group:        "VM",
		StartDir:     "SystemAO/vm/engine.html",
		RequireAdmin: true,
	})

	h := m.Host()
	if h.Ready {
		accel := "without KVM"
		if h.KVM {
			accel = "with KVM"
		}
		systemWideLogger.PrintAndLog("VM", "VM manager ready: QEMU "+h.QemuVersion+" "+accel, nil)
	} else {
		systemWideLogger.PrintAndLog("VM", "VM manager loaded, host not ready: "+h.Problems[0].Message, nil)
	}
	m.AutoStart()
}

// QemuShutdown runs in the shutdown sequence. VMs keep running across an
// ArozOS restart unless the admin chose otherwise; a host shutdown always
// shuts them down. Keep the wait under the stop timeout of the ArozOS
// service (90 s by default in systemd).
func QemuShutdown() {
	if vmManager == nil {
		return
	}
	s := vmManager.Settings()
	vmManager.Close(vmManager.HostShuttingDown() || s.StopWithArozOS, time.Duration(s.ShutdownWait)*time.Second)
}

// vmFolderGuard refuses to move, rename or delete a file or folder of a VM
// that is running (or being copied, exported or imported), on a local drive.
func vmFolderGuard(fsh *fs.FileSystemHandler, realpath string) error {
	if vmManager == nil || fsh == nil || !fsh.IsLocalDrive() {
		return nil
	}
	if name, busy := vmManager.FolderInUse(realpath); busy {
		return errors.New("This folder holds the virtual machine \"" + name + "\", which is in use. Power it off in VM Manager first.")
	}
	if name, lib := vmManager.LibraryAt(realpath); lib {
		return errors.New("This folder is the VM library \"" + name + "\". Remove the library in System Settings > Virtual Machines > VM Engine first.")
	}
	return nil
}

// vmFolderGuardVpath is vmFolderGuard for a virtual path of a user.
func vmFolderGuardVpath(username, vpath string) error {
	if vmManager == nil {
		return nil
	}
	fsh, subpath, err := GetFSHandlerSubpathFromVpath(vpath)
	if err != nil {
		return nil
	}
	rpath, err := fsh.FileSystemAbstraction.VirtualPathToRealPath(subpath, username)
	if err != nil {
		return nil
	}
	return vmFolderGuard(fsh, rpath)
}

// vmResolveFile turns a disc's virtual path into a local file the owner may read.
func vmResolveFile(owner, vpath string) (string, error) {
	p, err := vmResolve(owner, vpath, false)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(p)
	if err != nil {
		return "", errors.New("the file does not exist")
	}
	if !st.Mode().IsRegular() {
		return "", errors.New("not a file")
	}
	return p, nil
}

// vmResolveFolder turns a VM library's virtual path into a local folder the owner may write.
func vmResolveFolder(owner, vpath string) (string, error) {
	p, err := vmResolve(owner, vpath, true)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(p)
	if err != nil || !st.IsDir() {
		return "", errors.New("the folder does not exist")
	}
	return p, nil
}

func vmResolve(owner, vpath string, write bool) (string, error) {
	u, err := userHandler.GetUserInfoFromUsername(owner)
	if err != nil {
		return "", errors.New("the user " + owner + " no longer exists")
	}
	if write && !u.CanWrite(vpath) {
		return "", errors.New("no permission to write there")
	}
	if !write && !u.CanRead(vpath) {
		return "", errors.New("no permission to read it")
	}
	fsh, err := u.GetFileSystemHandlerFromVirtualPath(vpath)
	if err != nil {
		return "", err
	}
	// QEMU needs a local file it can seek in: no WebDAV, SMB, S3, share:/ or cluster:/.
	if fsh.IsNetworkDrive() || !fsh.IsLocalDrive() {
		return "", errors.New("it must be on a local drive")
	}
	rpath, err := fsh.FileSystemAbstraction.VirtualPathToRealPath(vpath, owner)
	if err != nil {
		return "", err
	}
	return filepath.Abs(rpath)
}

// vmReservedPorts are ArozOS's own ports, which VM port forwards may not take.
func vmReservedPorts() []int {
	ports := []int{*listen_port}
	if *use_tls {
		ports = append(ports, *tls_listen_port)
	}
	return ports
}
