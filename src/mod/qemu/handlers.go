package qemu

/*
	handlers.go

	HTTP endpoints under /system/vm/, registered admin-only in src/qemu.go.
	Endpoints that change something take POST and a csrft token (from
	/system/csrf/new). Definitions travel as JSON in the "config" form field.
*/

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"imuslab.com/arozos/mod/utils"
)

func sendJSON(w http.ResponseWriter, v interface{}) {
	b, err := json.Marshal(v)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendJSONResponse(w, string(b))
}

// changing checks method and token of a request that changes something and
// returns the signed-in user.
func (m *Manager) changing(w http.ResponseWriter, r *http.Request) (string, bool) {
	if r.Method != http.MethodPost {
		http.Error(w, "use POST", http.StatusMethodNotAllowed)
		return "", false
	}
	if m.opts.CheckCSRF != nil && !m.opts.CheckCSRF(w, r) {
		utils.SendErrorResponse(w, "invalid or expired security token (csrft)")
		return "", false
	}
	return m.actor(w, r)
}

func (m *Manager) actor(w http.ResponseWriter, r *http.Request) (string, bool) {
	if m.opts.Username == nil {
		utils.SendErrorResponse(w, "no user")
		return "", false
	}
	name, err := m.opts.Username(w, r)
	if err != nil || name == "" {
		utils.SendErrorResponse(w, "not signed in")
		return "", false
	}
	return name, true
}

func formJSON(r *http.Request, key string, v interface{}) error {
	s, err := utils.PostPara(r, key)
	if err != nil {
		return errors.New("missing " + key)
	}
	if err := decodeStrict([]byte(s), v); err != nil {
		return errors.New("invalid " + key + ": " + err.Error())
	}
	return nil
}

// HandleHostInfo serves the readiness checklist. ?refresh=true probes again.
func (m *Manager) HandleHostInfo(w http.ResponseWriter, r *http.Request) {
	h := m.Host()
	if refresh, _ := utils.GetBool(r, "refresh"); refresh {
		h = m.RefreshHost()
	}
	sendJSON(w, h)
}

// HandlePresets lists the OS presets of this host.
func (m *Manager) HandlePresets(w http.ResponseWriter, r *http.Request) {
	sendJSON(w, Presets(m.Host().Arch))
}

// HandleISOInspect guesses the OS of a disc: ?vpath=
func (m *Manager) HandleISOInspect(w http.ResponseWriter, r *http.Request) {
	user, ok := m.actor(w, r)
	if !ok {
		return
	}
	vpath, err := utils.GetPara(r, "vpath")
	if err != nil {
		utils.SendErrorResponse(w, "missing vpath")
		return
	}
	g, err := m.InspectISO(user, vpath)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, g)
}

// HandleList lists all VMs with live state and stats.
func (m *Manager) HandleList(w http.ResponseWriter, r *http.Request) {
	sendJSON(w, m.List())
}

// HandleGet returns one VM: ?id=
func (m *Manager) HandleGet(w http.ResponseWriter, r *http.Request) {
	id, err := utils.GetPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	d, err := m.Get(id)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, d)
}

// HandleCreate creates a VM: POST config=<CreateRequest JSON>, start=true to boot it.
func (m *Manager) HandleCreate(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	var req CreateRequest
	if err := formJSON(r, "config", &req); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	cfg, err := m.Create(req, user)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if start, _ := utils.PostBool(r, "start"); start {
		if err := m.Start(cfg.ID, false); err != nil {
			sendJSON(w, map[string]interface{}{"config": cfg, "startError": err.Error()})
			return
		}
	}
	sendJSON(w, map[string]interface{}{"config": cfg})
}

// HandleUpdate replaces a definition: POST id, config=<VMConfig JSON>.
func (m *Manager) HandleUpdate(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	id, err := utils.PostPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	var cfg VMConfig
	if err := formJSON(r, "config", &cfg); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if err := m.Update(id, &cfg, user); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleDelete removes a VM: POST id, keepDisks=true to leave its disks.
func (m *Manager) HandleDelete(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, err := utils.PostPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	keep, _ := utils.PostBool(r, "keepDisks")
	if err := m.Delete(id, keep); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandlePower runs a power action: POST id, action (start, shutdown,
// poweroff, reset, pause, resume), force=true to start despite low memory.
func (m *Manager) HandlePower(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, err := utils.PostPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	action, err := utils.PostPara(r, "action")
	if err != nil {
		utils.SendErrorResponse(w, "missing action")
		return
	}
	force, _ := utils.PostBool(r, "force")
	method, err := m.Power(id, action, force)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]interface{}{"ok": true, "method": method})
}

// HandleScreenshot serves the screen as PNG: ?id=&w=<width>
func (m *Manager) HandleScreenshot(w http.ResponseWriter, r *http.Request) {
	id, err := utils.GetPara(r, "id")
	if err != nil {
		http.Error(w, "missing id", http.StatusBadRequest)
		return
	}
	width, _ := utils.GetInt(r, "w")
	img, err := m.Screenshot(id, width)
	if errors.Is(err, ErrNoScreen) {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(img)))
	w.Write(img)
}

// HandleCommand returns the generated QEMU command line: ?id=
func (m *Manager) HandleCommand(w http.ResponseWriter, r *http.Request) {
	id, err := utils.GetPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	args, err := m.Command(id)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, args)
}

// HandleLog returns the tail of the QEMU log: ?id=&lines=
func (m *Manager) HandleLog(w http.ResponseWriter, r *http.Request) {
	id, err := utils.GetPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	lines, _ := utils.GetInt(r, "lines")
	text, err := m.Log(id, lines)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]string{"log": text})
}

// HandleLibraries lists the VM libraries.
func (m *Manager) HandleLibraries(w http.ResponseWriter, r *http.Request) {
	sendJSON(w, m.Libraries())
}

// HandleLibraryAdd adds a library: POST name, vpath.
func (m *Manager) HandleLibraryAdd(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	name, _ := utils.PostPara(r, "name")
	vpath, err := utils.PostPara(r, "vpath")
	if err != nil {
		utils.SendErrorResponse(w, "missing vpath")
		return
	}
	lib, err := m.AddLibrary(name, vpath, user)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, lib)
}

// HandleLibraryRemove forgets an empty library: POST id.
func (m *Manager) HandleLibraryRemove(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, err := utils.PostPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	if err := m.RemoveLibrary(id); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

func postInt(r *http.Request, key string) (int, error) {
	v, err := utils.PostPara(r, key)
	if err != nil {
		return 0, errors.New("missing " + key)
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return 0, errors.New("invalid " + key)
	}
	return n, nil
}

// HandleMedia puts a disc into a CD drive, also while the VM runs: POST id,
// drive (number), vpath (empty ejects; vmdrivers:/<name>.iso for a driver disc).
func (m *Manager) HandleMedia(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	id, err := utils.PostPara(r, "id")
	if err != nil {
		utils.SendErrorResponse(w, "missing id")
		return
	}
	drive, err := postInt(r, "drive")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	vpath, _ := utils.PostPara(r, "vpath")
	if err := m.SetMedia(id, drive, vpath, user); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleDiskAdd adds an empty disk to a powered off VM: POST id, sizeGiB, bus.
func (m *Manager) HandleDiskAdd(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	bus, _ := utils.PostPara(r, "bus")
	size, err := postInt(r, "sizeGiB")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	d, err := m.AddDisk(id, size, bus)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, d)
}

// HandleDiskResize grows a disk, also while the VM runs: POST id, file, sizeGiB.
func (m *Manager) HandleDiskResize(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	file, _ := utils.PostPara(r, "file")
	size, err := postInt(r, "sizeGiB")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if err := m.ResizeDisk(id, file, size); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleDiskRemove detaches a disk of a powered off VM: POST id, file, keep=true to keep its file.
func (m *Manager) HandleDiskRemove(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	file, _ := utils.PostPara(r, "file")
	keep, _ := utils.PostBool(r, "keep")
	if err := m.RemoveDisk(id, file, keep); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleDiskImport converts an existing image into a new disk in the
// background: POST id, vpath, bus, start=true to boot the VM afterwards.
// Progress shows in the VM's status (job).
func (m *Manager) HandleDiskImport(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	vpath, err := utils.PostPara(r, "vpath")
	if err != nil {
		utils.SendErrorResponse(w, "missing vpath")
		return
	}
	bus, _ := utils.PostPara(r, "bus")
	start, _ := utils.PostBool(r, "start")
	file, err := m.ImportDisk(id, vpath, bus, user, start)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]string{"file": file})
}

// HandleSnapshots lists the snapshots of a VM: GET id.
func (m *Manager) HandleSnapshots(w http.ResponseWriter, r *http.Request) {
	id, _ := utils.GetPara(r, "id")
	list, err := m.Snapshots(id)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, list)
}

// HandleSnapshotTake takes a snapshot in the background: POST id, name, description.
func (m *Manager) HandleSnapshotTake(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	name, _ := utils.PostPara(r, "name")
	desc, _ := utils.PostPara(r, "description")
	s, err := m.TakeSnapshot(id, name, desc, user)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]interface{}{"tag": s.Tag, "live": s.Live})
}

// HandleSnapshotRestore goes back to a snapshot in the background: POST id, tag.
func (m *Manager) HandleSnapshotRestore(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	tag, _ := utils.PostPara(r, "tag")
	if err := m.RestoreSnapshot(id, tag, user); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleSnapshotDelete deletes a snapshot in the background: POST id, tag.
func (m *Manager) HandleSnapshotDelete(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	tag, _ := utils.PostPara(r, "tag")
	if err := m.DeleteSnapshot(id, tag); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleDiscardState makes the next start a fresh boot: POST id.
func (m *Manager) HandleDiscardState(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.changing(w, r); !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	if err := m.DiscardSavedState(id); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleClone copies a powered off VM: POST id, name, library.
func (m *Manager) HandleClone(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	name, _ := utils.PostPara(r, "name")
	lib, _ := utils.PostPara(r, "library")
	cfg, err := m.Clone(id, CloneRequest{Name: name, Library: lib}, user)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]string{"id": cfg.ID})
}

// HandleExport writes a powered off VM into a file: POST id, format (arozvm
// or ova), folder (a virtual path). Answers the virtual path of the file.
func (m *Manager) HandleExport(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	id, _ := utils.PostPara(r, "id")
	format, _ := utils.PostPara(r, "format")
	folder, err := utils.PostPara(r, "folder")
	if err != nil {
		utils.SendErrorResponse(w, "missing folder")
		return
	}
	file, err := m.Export(id, ExportRequest{Format: format, Folder: folder}, user)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]string{"file": file})
}

// HandleImport brings a VM in from an .arozvm or .ova file: POST vpath,
// library, name, start=true to boot it afterwards.
func (m *Manager) HandleImport(w http.ResponseWriter, r *http.Request) {
	user, ok := m.changing(w, r)
	if !ok {
		return
	}
	vpath, err := utils.PostPara(r, "vpath")
	if err != nil {
		utils.SendErrorResponse(w, "missing vpath")
		return
	}
	lib, _ := utils.PostPara(r, "library")
	name, _ := utils.PostPara(r, "name")
	start, _ := utils.PostBool(r, "start")
	cfg, warnings, err := m.ImportVM(ImportRequest{VPath: vpath, Library: lib, Name: name, Start: start}, user)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]interface{}{"id": cfg.ID, "name": cfg.Name, "warnings": warnings})
}

// HandleEngineSettings answers the engine settings (GET), or saves them
// from the JSON "settings" form field (POST).
func (m *Manager) HandleEngineSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		sendJSON(w, map[string]interface{}{"settings": m.Settings(), "defaults": DefaultEngineSettings})
		return
	}
	if _, ok := m.changing(w, r); !ok {
		return
	}
	var s EngineSettings
	if err := formJSON(r, "settings", &s); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if err := m.SetSettings(s); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}
