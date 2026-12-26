package appstore

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"imuslab.com/arozos/mod/utils"
)

/*
	handlers.go

	HTTP API, registered by the core behind an administrator only router:

		/system/appstore/info              what the page needs to start
		/system/appstore/apps              lang, source (optional)
		/system/appstore/app               source, app, lang
		/system/appstore/image             source, app, kind, index
		/system/appstore/plan              source, app, lang; fills the install dialog
		/system/appstore/installed
		/system/appstore/jobs
		/system/appstore/job               id, from (line of the log)
		/system/appstore/hostpath          path; the folder behind a virtual path

	and, as POST with a CSRF token (csrft):

		/system/appstore/sources/add       url; also starts the download
		/system/appstore/sources/remove    id
		/system/appstore/sources/enable    id, enabled
		/system/appstore/sources/refresh   id (optional, every enabled one without)
		/system/appstore/settings          autorefresh, or datafolder
		/system/appstore/preview           request=<Request JSON>
		/system/appstore/install           request=<Request JSON>
		/system/appstore/uninstall         name, deletedata
		/system/appstore/jobs/cancel       id
		/system/appstore/jobs/dismiss      id
*/

// SourceInfo is a source as the page shows it
type SourceInfo struct {
	ID          string
	URL         string
	Name        string
	Maintainer  string
	Enabled     bool
	Apps        int
	Skipped     int
	CheckedAt   int64
	UpdatedAt   int64
	ErrorCode   string
	ErrorDetail string
	Refreshing  bool
	Received    int64 //Bytes of a running download
}

// Info is what the page needs to start. Without Docker only Available is set
type Info struct {
	Available    bool
	Architecture string
	Settings     Settings
	Sources      []SourceInfo

	DefaultDataFolder string //To suggest while Settings has none
}

// AppInfo is an app in the list, in one language
type AppInfo struct {
	Source      string
	ID          string
	Title       string
	Tagline     string
	Category    string
	Version     string
	Developer   string
	HasIcon     bool
	Unsupported string //Why it cannot run here: "architecture", "casaos" or ""
}

// AppDetail is the page of an app, in one language
type AppDetail struct {
	AppInfo
	Author        string
	Description   string
	ReleaseNotes  string
	Tips          []string
	Website       string
	Repo          string
	Docs          string
	UpdatedOn     string
	Architectures []string
	Images        []string
	Screenshots   int
	Compose       string
	Access        []Access //What it may do on this server
}

func sendJSON(w http.ResponseWriter, v interface{}) {
	js, err := json.Marshal(v)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendJSONResponse(w, string(js))
}

// unsupported says why an app cannot run on an engine of this architecture
func unsupported(app *App, architecture string) string {
	if app.NeedsCasaOS {
		return "casaos"
	}
	if !app.RunsOn(architecture) {
		return "architecture"
	}
	return ""
}

func toAppInfo(sourceID string, app *App, lang string, architecture string) AppInfo {
	return AppInfo{
		Source:      sourceID,
		ID:          app.ID,
		Title:       app.Title.In(lang),
		Tagline:     app.Tagline.In(lang),
		Category:    app.Category,
		Version:     app.Version,
		Developer:   app.Developer,
		HasIcon:     app.Icon != "",
		Unsupported: unsupported(app, architecture),
	}
}

// Info returns the state of the store in one language
func (m *Manager) Info(lang string) Info {
	if !m.opts.Available() {
		return Info{Sources: []SourceInfo{}}
	}
	m.mu.Lock()
	info := Info{Available: true, Settings: m.settings, Sources: []SourceInfo{}, DefaultDataFolder: m.opts.DefaultDataFolder}
	for _, source := range m.sources {
		item := SourceInfo{
			ID:          source.ID,
			URL:         source.URL,
			Name:        source.Name.In(lang),
			Maintainer:  source.Maintainer,
			Enabled:     source.Enabled,
			Apps:        source.Apps,
			Skipped:     source.Skipped,
			CheckedAt:   source.CheckedAt,
			UpdatedAt:   source.UpdatedAt,
			ErrorCode:   source.ErrorCode,
			ErrorDetail: source.ErrorDetail,
		}
		if state := m.refreshing[source.ID]; state != nil {
			item.Refreshing = true
			item.Received = state.received.Load()
		}
		info.Sources = append(info.Sources, item)
	}
	m.mu.Unlock()
	info.Architecture = normalizeArchitecture(m.opts.Architecture())
	return info
}

// Apps lists the apps of the enabled sources by title, or those of one source
func (m *Manager) Apps(only string, lang string) []AppInfo {
	results := []AppInfo{}
	architecture := m.opts.Architecture()
	for _, source := range m.Sources() {
		if !source.Enabled || (only != "" && source.ID != only) {
			continue
		}
		catalogue := m.catalogue(source.ID)
		if catalogue == nil {
			continue
		}
		for _, app := range catalogue.Apps {
			results = append(results, toAppInfo(source.ID, app, lang, architecture))
		}
	}
	sort.SliceStable(results, func(i, j int) bool {
		return strings.ToLower(results[i].Title) < strings.ToLower(results[j].Title)
	})
	return results
}

// ready answers a request the host cannot serve, or that changes something
// without being a POST with a valid token
func (m *Manager) ready(w http.ResponseWriter, r *http.Request, change bool) bool {
	if !m.opts.Available() {
		utils.SendErrorResponse(w, "Docker is not available on this host")
		return false
	}
	if !change {
		return true
	}
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return false
	}
	if !m.opts.ValidateToken(w, r) {
		http.Error(w, "Invalid CSRF token", http.StatusUnauthorized)
		return false
	}
	return true
}

// HandleInfo serves /system/appstore/info
func (m *Manager) HandleInfo(w http.ResponseWriter, r *http.Request) {
	lang, _ := utils.GetPara(r, "lang")
	sendJSON(w, m.Info(lang))
}

// HandleApps serves /system/appstore/apps
func (m *Manager) HandleApps(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, false) {
		return
	}
	lang, _ := utils.GetPara(r, "lang")
	source, _ := utils.GetPara(r, "source")
	sendJSON(w, m.Apps(source, lang))
}

// HandleApp serves /system/appstore/app
func (m *Manager) HandleApp(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, false) {
		return
	}
	lang, _ := utils.GetPara(r, "lang")
	source, _ := utils.GetPara(r, "source")
	id, _ := utils.GetPara(r, "app")
	detail, err := m.Detail(source, id)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	result := AppDetail{
		AppInfo:       toAppInfo(source, detail.App, lang, m.opts.Architecture()),
		Author:        detail.Author,
		Description:   detail.Description.In(lang),
		ReleaseNotes:  detail.ReleaseNotes.In(lang),
		Tips:          []string{},
		Website:       detail.Website,
		Repo:          detail.Repo,
		Docs:          detail.Docs,
		UpdatedOn:     detail.UpdatedOn,
		Architectures: detail.Architectures,
		Images:        detail.Images,
		Screenshots:   len(detail.Screenshots),
		Compose:       detail.Compose,
		Access:        m.appAccess(detail),
	}
	for _, tip := range detail.Tips {
		result.Tips = append(result.Tips, tip.In(lang))
	}
	sendJSON(w, result)
}

// HandleImage serves /system/appstore/image
func (m *Manager) HandleImage(w http.ResponseWriter, r *http.Request) {
	if !m.opts.Available() {
		http.NotFound(w, r)
		return
	}
	source, _ := utils.GetPara(r, "source")
	id, _ := utils.GetPara(r, "app")
	kind, _ := utils.GetPara(r, "kind")
	index := 0
	if text, err := utils.GetPara(r, "index"); err == nil {
		if index, err = strconv.Atoi(text); err != nil {
			index = -1
		}
	}
	content, contentType, err := m.Image(source, id, kind, index)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	header := w.Header()
	header.Set("Content-Type", contentType)
	header.Set("X-Content-Type-Options", "nosniff")
	//An SVG opened on its own must not run scripts as this server
	header.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox")
	//The page adds the time of the last update to the address
	header.Set("Cache-Control", "private, max-age=604800")
	header.Set("Content-Length", strconv.Itoa(len(content)))
	w.Write(content)
}

// HandleSourceAdd serves /system/appstore/sources/add
func (m *Manager) HandleSourceAdd(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, true) {
		return
	}
	address, _ := utils.PostPara(r, "url")
	id, err := m.AddSource(address)
	if err == nil {
		err = m.StartRefresh(id)
	}
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendJSON(w, map[string]string{"ID": id})
}

// HandleSourceRemove serves /system/appstore/sources/remove
func (m *Manager) HandleSourceRemove(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, true) {
		return
	}
	id, _ := utils.PostPara(r, "id")
	if err := m.RemoveSource(id); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleSourceEnable serves /system/appstore/sources/enable
func (m *Manager) HandleSourceEnable(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, true) {
		return
	}
	id, _ := utils.PostPara(r, "id")
	enabled, err := utils.PostBool(r, "enabled")
	if err == nil {
		err = m.EnableSource(id, enabled)
	}
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}

// HandleSourceRefresh serves /system/appstore/sources/refresh
func (m *Manager) HandleSourceRefresh(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, true) {
		return
	}
	if id, err := utils.PostPara(r, "id"); err == nil {
		if err := m.StartRefresh(id); err != nil {
			utils.SendErrorResponse(w, err.Error())
			return
		}
		utils.SendOK(w)
		return
	}
	for _, source := range m.Sources() {
		if source.Enabled {
			m.StartRefresh(source.ID)
		}
	}
	utils.SendOK(w)
}

// HandleSettings serves /system/appstore/settings
func (m *Manager) HandleSettings(w http.ResponseWriter, r *http.Request) {
	if !m.ready(w, r, true) {
		return
	}
	folder, err := utils.PostPara(r, "datafolder")
	if err == nil {
		err = m.SetDataFolder(folder)
	} else {
		settings := m.Settings()
		settings.AutoRefresh, err = utils.PostBool(r, "autorefresh")
		if err == nil {
			err = m.SetSettings(settings)
		}
	}
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}
