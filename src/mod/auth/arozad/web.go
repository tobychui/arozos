package arozad

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/utils"
)

/*
	web.go

	The endpoints of the settings page. All of them are for administrators;
	main registers them that way and checks the CSRF token of the ones that
	change something.
*/

// Routes returns the endpoints by the last part of their address. Everything
// but "status" and "certificate" changes something.
func (m *Manager) Routes() map[string]http.HandlerFunc {
	return map[string]http.HandlerFunc{
		"status":          m.handleStatus,
		"certificate":     m.handleCertificate,
		"server":          m.handleServer,
		"services/add":    m.handleAddService,
		"services/remove": m.handleRemoveService,
		"member/look":     m.handleLook,
		"member/join":     m.handleJoin,
		"member/settings": m.handleMemberSettings,
		"member/sync":     m.handleSync,
		"member/leave":    m.handleLeave,
		"member/adopt":    m.handleAdopt,
		"member/release":  m.handleRelease,
	}
}

// ReadOnlyRoute reports whether an endpoint of Routes changes nothing
func ReadOnlyRoute(route string) bool { return route == "status" || route == "certificate" }

func send(w http.ResponseWriter, value any) {
	content, err := json.Marshal(value)
	if err != nil {
		utils.SendErrorResponse(w, "Internal error")
		return
	}
	utils.SendJSONResponse(w, string(content))
}

type problemView struct {
	Error string            `json:"error"`
	Key   string            `json:"key"`
	Args  map[string]string `json:"args"`
}

func viewProblem(p *Problem) *problemView {
	if p == nil {
		return nil
	}
	return &problemView{Error: p.Error(), Key: p.Key, Args: p.Args}
}

// answer sends OK or what went wrong
func answer(w http.ResponseWriter, err error) {
	if err == nil {
		utils.SendOK(w)
		return
	}
	var p *Problem
	if !errors.As(err, &p) {
		logger.PrintAndLog(logTitle, "A change of the settings failed", err)
		p = &Problem{Key: "internal", Text: err.Error()}
	}
	send(w, viewProblem(p))
}

type serverView struct {
	ServerSettings
	Running     bool          `json:"running"`
	Problem     *problemView  `json:"problem"`
	Contents    *Contents     `json:"contents"`
	Addresses   []string      `json:"addresses"`
	Fingerprint string        `json:"fingerprint"`
	Services    []ServiceView `json:"services"`
}

type memberView struct {
	*MemberStatus
	Problem *problemView `json:"problem"`
}

func (m *Manager) handleStatus(w http.ResponseWriter, r *http.Request) {
	settings, running, problem := m.Server()
	server := serverView{ServerSettings: settings, Running: running, Problem: viewProblem(problem), Services: m.Services()}
	if running {
		contents, err := m.Contents()
		if err != nil {
			logger.PrintAndLog(logTitle, "The accounts could not be read", err)
		}
		server.Contents = contents
		server.Addresses = m.ReachableAt()
		m.mu.Lock()
		if m.certs != nil {
			server.Fingerprint = fingerprint(m.certs.authority)
		}
		m.mu.Unlock()
	}
	view := struct {
		Server serverView  `json:"server"`
		Member *memberView `json:"member"`
		Groups []Group     `json:"groups"`
		Now    int64       `json:"now"`
	}{Server: server, Groups: m.opt.Accounts.ListGroups(), Now: time.Now().Unix()}
	if status := m.Member(); status != nil {
		view.Member = &memberView{MemberStatus: status, Problem: viewProblem(status.Error)}
	}
	send(w, view)
}

func (m *Manager) handleCertificate(w http.ResponseWriter, r *http.Request) {
	content, err := m.Certificate()
	if err != nil {
		answer(w, err)
		return
	}
	settings, _, _ := m.Server()
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="`+settings.Domain+`-ca.pem"`)
	w.Write(content)
}

func (m *Manager) handleServer(w http.ResponseWriter, r *http.Request) {
	settings := ServerSettings{}
	if err := json.Unmarshal([]byte(r.PostFormValue("settings")), &settings); err != nil {
		utils.SendErrorResponse(w, "Invalid settings")
		return
	}
	answer(w, m.SetServer(settings))
}

func (m *Manager) handleAddService(w http.ResponseWriter, r *http.Request) {
	name := r.PostFormValue("name")
	if r.PostFormValue("kind") == KindServer {
		code, err := m.NewJoinCode(name)
		if err != nil {
			answer(w, err)
			return
		}
		send(w, map[string]string{"code": code})
		return
	}
	dn, password, err := m.NewApp(name)
	if err != nil {
		answer(w, err)
		return
	}
	send(w, map[string]string{"dn": dn, "password": password})
}

func (m *Manager) handleRemoveService(w http.ResponseWriter, r *http.Request) {
	answer(w, m.RemoveService(r.PostFormValue("name")))
}

func (m *Manager) handleLook(w http.ResponseWriter, r *http.Request) {
	preview, err := m.LookAt(r.PostFormValue("code"))
	if err != nil {
		answer(w, err)
		return
	}
	send(w, preview)
}

func readChoice(r *http.Request) (MemberChoice, error) {
	choice := MemberChoice{}
	if err := json.Unmarshal([]byte(r.PostFormValue("choice")), &choice); err != nil {
		return choice, problem("choice", "Invalid settings")
	}
	if len(choice.Groups) > 1000 {
		return choice, problem("choice", "Invalid settings")
	}
	return choice, nil
}

func (m *Manager) handleJoin(w http.ResponseWriter, r *http.Request) {
	choice, err := readChoice(r)
	if err == nil {
		err = m.Join(r.PostFormValue("code"), choice)
	}
	answer(w, err)
}

func (m *Manager) handleMemberSettings(w http.ResponseWriter, r *http.Request) {
	choice, err := readChoice(r)
	if err == nil {
		err = m.SetMember(choice, strings.FieldsFunc(r.PostFormValue("addresses"), func(r rune) bool { return r == ',' || r == '\n' || r == ' ' || r == '\r' }))
	}
	answer(w, err)
}

func (m *Manager) handleSync(w http.ResponseWriter, r *http.Request) { answer(w, m.Sync()) }

func (m *Manager) handleLeave(w http.ResponseWriter, r *http.Request) {
	remove, err := strconv.ParseBool(r.PostFormValue("remove"))
	if err != nil {
		utils.SendErrorResponse(w, "Say whether to remove the accounts")
		return
	}
	caller := ""
	if m.opt.CurrentUser != nil {
		caller = m.opt.CurrentUser(w, r)
	}
	answer(w, m.Leave(remove, caller))
}

func (m *Manager) handleAdopt(w http.ResponseWriter, r *http.Request) {
	answer(w, m.Adopt(r.PostFormValue("name")))
}

func (m *Manager) handleRelease(w http.ResponseWriter, r *http.Request) {
	answer(w, m.Release(r.PostFormValue("name")))
}
