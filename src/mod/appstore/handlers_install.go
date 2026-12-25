package appstore

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"imuslab.com/arozos/mod/utils"
)

const maxRequestSize = 2 << 20

// answer sends a result, or the error
func answer(w http.ResponseWriter, result interface{}, err error) {
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, result)
}

// readRequest reads the choices of the install dialog
func readRequest(r *http.Request) (Request, error) {
	request := Request{}
	js, err := utils.PostPara(r, "request")
	if err != nil {
		return request, err
	}
	if json.Unmarshal([]byte(js), &request) != nil {
		return request, errors.New("invalid request given")
	}
	return request, nil
}

// HandlePlan serves /system/appstore/plan
func (m *Manager) HandlePlan(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, false) {
		return
	}
	source, _ := utils.GetPara(r, "source")
	app, _ := utils.GetPara(r, "app")
	lang, _ := utils.GetPara(r, "lang")
	plan, err := m.Plan(source, app, lang)
	answer(w, plan, err)
}

// HandlePreview serves /system/appstore/preview
func (m *Manager) HandlePreview(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestSize)
	if !m.ready(w, r, true) {
		return
	}
	request, err := readRequest(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	reply, err := m.Preview(request)
	answer(w, reply, err)
}

// HandleInstall serves /system/appstore/install
func (m *Manager) HandleInstall(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestSize)
	if !m.ready(w, r, true) {
		return
	}
	request, err := readRequest(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	reply, err := m.Install(request, m.opts.User(w, r))
	answer(w, reply, err)
}

// HandleUninstall serves /system/appstore/uninstall
func (m *Manager) HandleUninstall(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, true) {
		return
	}
	name, _ := utils.PostPara(r, "name")
	if !validProjectName(name) {
		utils.SendErrorResponse(w, "App not found")
		return
	}
	deleteData, _ := utils.PostBool(r, "deletedata")
	id, err := m.Uninstall(name, deleteData, m.opts.User(w, r))
	answer(w, map[string]string{"Job": id}, err)
}

// HandleInstalled serves /system/appstore/installed
func (m *Manager) HandleInstalled(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, false) {
		return
	}
	apps, err := m.Installed()
	answer(w, apps, err)
}

// HandleJobs serves /system/appstore/jobs
func (m *Manager) HandleJobs(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, false) {
		return
	}
	sendJSON(w, m.Jobs())
}

// HandleJob serves /system/appstore/job
func (m *Manager) HandleJob(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, false) {
		return
	}
	id, _ := utils.GetPara(r, "id")
	text, _ := utils.GetPara(r, "from")
	from, _ := strconv.Atoi(text)
	log, err := m.Job(id, from)
	answer(w, log, err)
}

// HandleJobCancel serves /system/appstore/jobs/cancel
func (m *Manager) HandleJobCancel(w http.ResponseWriter, r *http.Request) {
	m.changeJob(w, r, m.CancelJob)
}

// HandleJobDismiss serves /system/appstore/jobs/dismiss
func (m *Manager) HandleJobDismiss(w http.ResponseWriter, r *http.Request) {
	m.changeJob(w, r, m.DismissJob)
}

func (m *Manager) changeJob(w http.ResponseWriter, r *http.Request, change func(id string) error) {
	if !m.ready(w, r, true) {
		return
	}
	id, _ := utils.PostPara(r, "id")
	if err := change(id); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleHostPath serves /system/appstore/hostpath
func (m *Manager) HandleHostPath(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, false) {
		return
	}
	virtualPath, _ := utils.GetPara(r, "path")
	folder, err := m.opts.HostPath(w, r, virtualPath)
	answer(w, map[string]string{"Path": folder}, err)
}
