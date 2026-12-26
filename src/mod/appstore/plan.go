package appstore

import (
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

/*
	plan.go

	What the install dialog of an app is filled in with, and the last look at
	the finished compose file before anything runs.
*/

// PortField is a port in the install dialog
type PortField struct {
	Key         string
	Service     string
	Target      string
	Protocol    string
	Wanted      string //The port the store asks for
	Value       string //A free one
	Description string
}

// FolderField is a folder in the install dialog
type FolderField struct {
	Key         string
	Service     string
	Target      string
	Value       string
	ReadOnly    bool
	HasData     bool //There are files in it already
	Description string
}

// SettingField is an environment setting in the install dialog
type SettingField struct {
	Key         string
	Service     string
	Name        string
	Value       string
	Secret      bool //A password everybody can read in the store
	Description string
}

// Plan is an app ready to be installed, as far as it can be prepared
type Plan struct {
	Name        string
	Title       string
	Ports       []PortField
	Folders     []FolderField
	Settings    []SettingField
	Web         WebPage
	WebKey      string //The port field Web.Port follows, "" for a fixed number
	SecureKey   string //The HTTPS port of an app whose page usually needs it, see httpsPort
	HostNetwork bool   //Uses the network of the server, so no port can be changed
	Access      []Access
	Remembered  bool //Filled in with the answers of an earlier install
}

// surroundings is what is already on this server
type surroundings struct {
	names      map[string]bool //Compose projects
	containers map[string]bool //Container names
	folders    []usedFolder    //Folders apps use
	drives     []string        //Drives of ArozOS

	//portUser names who uses a port, "" when it is free
	portUser func(port int, protocol string) string
}

// usedFolder is a folder that a stack uses
type usedFolder struct {
	path  string
	stack string
}

var (
	secretName  = regexp.MustCompile(`(?i)(pass(word|wd)?|pwd|secret|token|salt|(encryption|app|admin)_?key|jwt)`)
	secretOther = regexp.MustCompile(`(?i)(_file|_enabled|_expir\w*|_ttl|_length|_login|_hash_?algo\w*)$`)
	webPortText = regexp.MustCompile(`(?i)(\bweb|gui\b|\bhttp|\bui\b|dashboard)`)
)

// isSecret reports whether a setting holds a password that came with the store
func isSecret(name string, value string) bool {
	if value == "" || strings.HasPrefix(value, "/") || strings.Contains(value, "$") ||
		!secretName.MatchString(name) || secretOther.MatchString(name) {
		return false
	}
	switch strings.ToLower(value) {
	case "true", "false", "yes", "no", "on", "off", "none":
		return false
	}
	//A number is a limit or a time, not a password
	_, err := strconv.Atoi(value)
	return err != nil || len(value) > 8
}

// describe returns the store's words for a port, folder or setting
func describe(service *yaml.Node, list string, container string, lang string) string {
	_, entries := items(mapValue(service, storeKey), list)
	for _, item := range entries {
		item = resolveAlias(item)
		if mapText(item, "container") != container {
			continue
		}
		text := Text{}
		if node := mapValue(item, "description"); node != nil {
			text.UnmarshalYAML(node)
		}
		return clip(text.In(lang), 1000)
	}
	return ""
}

// uniqueName adds -2, -3 and so on to a name in use
func uniqueName(name string, taken func(string) bool) string {
	if !taken(name) {
		return name
	}
	if len(name) > maxNameLength-4 {
		name = strings.TrimRight(name[:maxNameLength-4], "-_")
	}
	for i := 2; ; i++ {
		if candidate := name + "-" + strconv.Itoa(i); !taken(candidate) {
			return candidate
		}
	}
}

// ownFolder returns the name of the folder below AppData that holds a path of
// the data folder, or ""
func ownFolder(dataDir string, source string) string {
	base := filepath.Join(dataDir, appDataFolder)
	if !within(base, source) || comparablePath(base) == comparablePath(source) {
		return ""
	}
	rest, err := filepath.Rel(base, source)
	if err != nil {
		return ""
	}
	name, _, _ := strings.Cut(filepath.ToSlash(rest), "/")
	if name == "" || name == "." || name == ".." {
		return ""
	}
	return name
}

// hasData reports whether there is something in a folder
func hasData(folder string) bool {
	directory, err := os.Open(folder)
	if err != nil {
		return false
	}
	defer directory.Close()
	names, _ := directory.Readdirnames(1)
	return len(names) > 0
}

// makePlan prepares the install of an app from its compose file
func makePlan(content string, app *App, place Place, around surroundings, lang string) (*Plan, error) {
	p, err := openProject(content)
	if err != nil {
		return nil, err
	}
	wantedName := mapText(p.root, "name")
	if wantedName == "" {
		wantedName = app.Folder
	}
	plan := &Plan{
		Name:     uniqueName(projectName(wantedName), func(name string) bool { return around.names[name] }),
		Title:    app.Title.In(lang),
		Ports:    []PortField{},
		Folders:  []FolderField{},
		Settings: []SettingField{},
	}
	p.substitute(place.variables(plan.Name))
	services := map[string]*yaml.Node{}
	for _, service := range p.services {
		services[service.name] = service.node
		plan.HostNetwork = plan.HostNetwork || mapText(service.node, "network_mode") == "host"
	}

	plan.planPorts(p, services, around, lang)
	plan.planFolders(p, services, place, around, lang)
	for _, setting := range p.environment() {
		value := setting.shown()
		plan.Settings = append(plan.Settings, SettingField{
			Key: setting.key, Service: setting.service, Name: setting.name, Value: value,
			Secret:      isSecret(setting.name, value),
			Description: describe(services[setting.service], "envs", setting.name, lang),
		})
	}
	return plan, nil
}

// planPorts suggests free ports and finds the one of the app's page
func (plan *Plan) planPorts(p *project, services map[string]*yaml.Node, around surroundings, lang string) {
	ports := p.ports()

	//The same mapping for tcp and udp stays one number. Services that ask for
	//the same number otherwise get one each
	mapping := func(port *portEntry) string { return port.service + "/" + port.target + "/" + port.wanted() }
	protocols := map[string][]string{}
	for _, port := range ports {
		protocols[mapping(port)] = append(protocols[mapping(port)], port.protocol)
	}
	given := map[string]bool{}
	chosen := map[string]string{}
	for _, port := range ports {
		group := mapping(port)
		if _, done := chosen[group]; done {
			continue
		}
		first, last, _ := portRange(port.wanted())
		start := freePort(first, func(candidate int) bool {
			for number := candidate; number <= candidate+last-first; number++ {
				if number > 65535 {
					return true
				}
				for _, protocol := range protocols[group] {
					if given[portKey(number, protocol)] || around.portUser(number, protocol) != "" {
						return true
					}
				}
			}
			return false
		})
		value := ""
		if start > 0 {
			value = strconv.Itoa(start)
			if last > first {
				value += "-" + strconv.Itoa(start+last-first)
			}
			for number := start; number <= start+last-first; number++ {
				for _, protocol := range protocols[group] {
					given[portKey(number, protocol)] = true
				}
			}
		}
		chosen[group] = value
	}
	for _, port := range ports {
		plan.Ports = append(plan.Ports, PortField{
			Key: port.key, Service: port.service, Target: port.target, Protocol: port.protocol,
			Wanted: port.wanted(), Value: chosen[mapping(port)],
			Description: describe(services[port.service], "ports", port.target, lang),
		})
	}

	store := mapValue(p.root, storeKey)
	plan.Web = WebPage{Path: startPath(mapText(store, "index")), Secure: strings.EqualFold(mapText(store, "scheme"), "https")}
	plan.WebKey = webPort(ports, plan.Ports, mapText(store, "port_map"), mapText(store, "main"))
	plan.SecureKey = httpsPort(ports, services)
	if plan.WebKey == "" && plan.HostNetwork {
		plan.Web.Port, _, _ = portRange(mapText(store, "port_map"))
	}
	for _, port := range plan.Ports {
		if port.Key == plan.WebKey {
			plan.Web.Port, _, _ = portRange(port.Value)
		}
	}
}

// wanted is the port the store asks for on the server
func (e *portEntry) wanted() string {
	if e.published == "" {
		return e.target
	}
	return e.published
}

// webPort returns the key of the port with the app's page: the one the store
// names, on the service the store names if there are several. Without one, a
// port that is described as such, or the only one there is
func webPort(ports []*portEntry, fields []PortField, named string, service string) string {
	best, points := "", 0
	pages := 0
	for i, port := range ports {
		if port.protocol != "tcp" || strings.Contains(port.target, "-") {
			continue
		}
		pages++
		score := 0
		switch {
		case named == "":
			if webPortText.MatchString(fields[i].Description) {
				score = 1
			}
		case port.published == named:
			score = 4
		case port.target == named:
			score = 2
		}
		if score > 0 && port.service == service {
			score++
		}
		if score > points {
			best, points = port.key, score
		}
	}
	if best == "" && named == "" && pages == 1 {
		for _, port := range ports {
			if port.protocol == "tcp" && !strings.Contains(port.target, "-") {
				return port.key
			}
		}
	}
	return best
}

// httpsPort returns the key of the HTTPS port of a LinuxServer app that shows a
// desktop program, or "". These answer HTTP on 3000 and HTTPS on 3001. Browsers
// only offer the video functions their page needs over HTTPS, but the store names
// port 3000, so the dialog points to the other one
func httpsPort(ports []*portEntry, services map[string]*yaml.Node) string {
	plain := map[string]bool{}
	for _, port := range ports {
		if port.protocol == "tcp" && port.target == "3000" {
			plain[port.service] = true
		}
	}
	for _, port := range ports {
		image := "/" + strings.ToLower(mapText(services[port.service], "image"))
		if port.protocol == "tcp" && port.target == "3001" && plain[port.service] && strings.Contains(image, "/linuxserver/") {
			return port.key
		}
	}
	return ""
}

// startPath cleans the path an app's page starts at
func startPath(index string) string {
	index = strings.TrimSpace(index)
	if strings.ContainsAny(index, "\\\r\n\t<>\"'` ") || strings.Contains(index, "://") {
		return "/"
	}
	return "/" + strings.TrimLeft(index, "/")
}

// planFolders maps the folders of an app to this server. When another app uses
// the same one below AppData, this one gets its own
func (plan *Plan) planFolders(p *project, services map[string]*yaml.Node, place Place, around surroundings, lang string) {
	renamed := map[string]string{}
	base := filepath.Join(place.DataDir, appDataFolder)
	for _, mount := range p.mounts() {
		if mount.pipe {
			continue
		}
		source := place.hostPath(mount.source, plan.Name)
		if own := ownFolder(place.DataDir, source); own != "" {
			if _, done := renamed[own]; !done {
				renamed[own] = uniqueName(own, func(name string) bool {
					for _, used := range around.folders {
						if within(filepath.Join(base, name), used.path) {
							return true
						}
					}
					return false
				})
			}
			rest, _ := filepath.Rel(filepath.Join(base, own), source)
			source = filepath.Join(base, renamed[own], rest)
		}
		plan.Folders = append(plan.Folders, FolderField{
			Key: mount.key, Service: mount.service, Target: mount.target, Value: source, ReadOnly: mount.readOnly,
			HasData:     within(place.DataDir, source) && hasData(source),
			Description: describe(services[mount.service], "volumes", mount.target, lang),
		})
	}
}

// answers are what the dialog sends when nothing is changed in it
func (plan *Plan) answers() Answers {
	answers := Answers{Name: plan.Name, Web: plan.Web, Ports: map[string]string{}, Folders: map[string]string{}, Environment: map[string]string{}}
	for _, port := range plan.Ports {
		answers.Ports[port.Key] = port.Value
	}
	for _, folder := range plan.Folders {
		answers.Folders[folder.Key] = folder.Value
	}
	for _, setting := range plan.Settings {
		answers.Environment[setting.Key] = setting.Value
	}
	return answers
}

/* ---------- The finished compose file ---------- */

// systemFolders are places a missing folder is not simply created in
var systemFolders = nameSet(`bin boot dev etc lib lib64 proc run sbin sys usr`)

// inSystemFolder reports whether a path belongs to the operating system
func inSystemFolder(source string) bool {
	parts := strings.Split(strings.Trim(filepath.ToSlash(filepath.Clean(source)), "/"), "/")
	if len(parts) > 1 && parts[0] == "var" && parts[1] == "run" {
		return true
	}
	return systemFolders[parts[0]]
}

// insideDocker reports whether a path is not one of this server: the socket is
// provided by Docker, and on Windows a Linux path is in Docker's own Linux
func insideDocker(source string) bool {
	return dockerSocket.MatchString(source) || (runtime.GOOS == "windows" && strings.HasPrefix(source, "/"))
}

// looksLikeFile guesses whether a mount is a file, such as traefik.toml. Docker
// would create a folder of that name, which the app cannot read
func looksLikeFile(source string, target string) bool {
	named := func(name string) bool {
		extension := path.Ext(name)
		return len(extension) > 1 && len(extension) <= 6 && extension != name && extension != ".d"
	}
	return named(filepath.Base(source)) && named(path.Base(target))
}

// newFolder is one that has to be created, with the user the app runs as
type newFolder struct {
	path    string
	userID  int
	groupID int
}

// review is the last look at a compose file before it runs
type review struct {
	access   []Access
	problems []Problem
	folders  []newFolder
}

// userOf returns the user a service works as on its folders
func userOf(service *yaml.Node, settings map[string]string, place Place) (int, int) {
	userID, groupID := place.UserID, place.GroupID
	user, group, _ := strings.Cut(mapText(service, "user"), ":")
	for _, id := range []string{user, settings["PUID"]} {
		if number, err := strconv.Atoi(id); err == nil && number >= 0 {
			userID = number
		}
	}
	for _, id := range []string{group, settings["PGID"]} {
		if number, err := strconv.Atoi(id); err == nil && number >= 0 {
			groupID = number
		}
	}
	return userID, groupID
}

// reviewCompose checks the file `docker compose config --format json` made, in
// which every value is final
func reviewCompose(canonical string, place Place, around surroundings, web WebPage) (*review, error) {
	p, err := openProject(canonical)
	if err != nil {
		return nil, err
	}
	result := &review{access: p.access(place.DataDir, around.drives), problems: []Problem{}}
	problem := func(code string, detail string, by string) {
		result.problems = append(result.problems, Problem{Code: code, Detail: detail, By: by})
	}

	hostNetwork := false
	settings := map[string]map[string]string{}
	for _, setting := range p.environment() {
		if settings[setting.service] == nil {
			settings[setting.service] = map[string]string{}
		}
		settings[setting.service][setting.name] = setting.value
	}
	services := map[string]*yaml.Node{}
	for _, service := range p.services {
		services[service.name] = service.node
		hostNetwork = hostNetwork || mapText(service.node, "network_mode") == "host"
		if name := mapText(service.node, "container_name"); name != "" && around.containers[name] {
			problem("containername", name, "")
		}
	}

	own := map[string]string{} //Address each port is published on
	webFound := false
	for _, port := range p.ports() {
		first, last, ok := portRange(port.published)
		if !ok {
			continue
		}
		for number := first; number <= last; number++ {
			key := portKey(number, port.protocol)
			if address, used := own[key]; used && (address == port.hostIP || address == "" || port.hostIP == "") {
				problem("portrepeated", strconv.Itoa(number), "")
			} else if by := around.portUser(number, port.protocol); by != "" {
				problem("portused", strconv.Itoa(number), by)
			}
			own[key] = port.hostIP
			webFound = webFound || (number == web.Port && port.protocol == "tcp")
		}
	}
	if web.Port < 0 || web.Port > 65535 || (web.Port > 0 && !webFound && !hostNetwork) {
		problem("webport", strconv.Itoa(web.Port), "")
	}

	result.access = append(sharedData(p, place, around.folders), result.access...)
	planned := map[string]bool{}
	for _, mount := range p.mounts() {
		if mount.pipe || planned[mount.source] || insideDocker(mount.source) {
			continue
		}
		planned[mount.source] = true
		if _, err := os.Stat(mount.source); err == nil || !os.IsNotExist(err) {
			continue
		}
		switch {
		case looksLikeFile(mount.source, mount.target):
			problem("missingfile", mount.source, "")
		case inSystemFolder(mount.source):
			problem("missingfolder", mount.source, "")
		default:
			folder := newFolder{path: mount.source}
			folder.userID, folder.groupID = userOf(services[mount.service], settings[mount.service], place)
			result.folders = append(result.folders, folder)
		}
	}
	return result, nil
}

// sharedData lists the folders of other apps that this one may write to. Some
// apps are meant to work together like that, but two copies of a database on the
// same files destroy them
func sharedData(p *project, place Place, folders []usedFolder) []Access {
	results := []Access{}
	seen := map[string]bool{}
	writes := func(service string, source string) {
		if ownFolder(place.DataDir, source) == "" {
			return
		}
		for _, used := range folders {
			//Something that uses all of the data folder, like a file manager, does not count
			if ownFolder(place.DataDir, used.path) == "" || !(within(used.path, source) || within(source, used.path)) {
				continue
			}
			item := Access{Kind: accessShared, Service: service, Detail: source, By: used.stack, Danger: true}
			item.ID = strings.Join([]string{item.Kind, item.Service, item.Detail, item.By}, "|")
			if !seen[item.ID] {
				seen[item.ID] = true
				results = append(results, item)
			}
		}
	}
	for _, mount := range p.mounts() {
		if !mount.pipe && !mount.readOnly {
			writes(mount.service, mount.source)
		}
	}
	//A volume bound to a folder writes to it too
	for _, volume := range p.volumes("") {
		if isHostPath(volume.device) {
			writes("", volume.device)
		}
	}
	return results
}

/* ---------- Containers on this server ---------- */

// Container is a container on this server, running or not
type Container struct {
	Name     string
	Project  string //Compose project, "" when it was started without compose
	Service  string
	State    string //running, exited, restarting, ...
	ExitCode int
	Restarts int
	Ports    []string //8080/tcp
}

// look collects what is already on this server
func (m *Manager) look() (surroundings, error) {
	around := surroundings{names: map[string]bool{}, containers: map[string]bool{}, drives: m.opts.Drives()}
	users := portUsers{}
	for port, user := range m.opts.ReservedPorts() {
		users.add(strconv.Itoa(port), "tcp", user)
		users.add(strconv.Itoa(port), "udp", user)
	}
	containers, err := m.opts.Engine.Containers()
	if err != nil {
		return around, err
	}
	for _, container := range containers {
		around.containers[container.Name] = true
		if container.Project != "" {
			around.names[container.Project] = true
		}
		for _, port := range container.Ports {
			number, protocol, _ := strings.Cut(port, "/")
			users.add(number, protocol, container.Name)
		}
	}
	stacks, err := m.opts.Engine.Stacks()
	if err != nil {
		return around, err
	}
	sort.Strings(stacks)
	for _, stack := range stacks {
		around.names[strings.ToLower(stack)] = true
		p := m.openStack(stack)
		if p == nil {
			continue
		}
		for _, port := range p.ports() {
			users.add(port.published, port.protocol, stack)
		}
		for _, source := range p.hostFolders() {
			around.folders = append(around.folders, usedFolder{path: source, stack: stack})
		}
	}
	around.portUser = func(port int, protocol string) string {
		if user := users[portKey(port, protocol)]; user != "" {
			return user
		}
		if m.portListening(port, protocol) {
			return "?"
		}
		return ""
	}
	return around, nil
}

// openStack reads the compose file of a stack, or returns nil
func (m *Manager) openStack(name string) *project {
	content, err := m.opts.Engine.StackFile(name)
	if err != nil {
		return nil
	}
	p, err := openProject(content)
	if err != nil {
		return nil
	}
	return p
}

// place describes this server for the variables of a store
func (m *Manager) place() Place {
	place := Place{DataDir: m.DataFolder(), TimeZone: m.opts.TimeZone()}
	if place.TimeZone == "" {
		place.TimeZone = "Etc/UTC"
	}
	place.UserID, place.GroupID = appUser(place.DataDir)
	return place
}

// DataFolder is where apps keep their files: the chosen folder, or the one
// that is suggested until an administrator chose
func (m *Manager) DataFolder() string {
	if folder := m.Settings().DataFolder; folder != "" {
		return folder
	}
	return m.opts.DefaultDataFolder
}

// Plan prepares the install of an app
func (m *Manager) Plan(sourceID string, appID string, lang string) (*Plan, error) {
	detail, err := m.Detail(sourceID, appID)
	if err != nil {
		return nil, err
	}
	around, err := m.look()
	if err != nil {
		return nil, err
	}
	place := m.place()
	plan, err := makePlan(detail.Compose, detail.App, place, around, lang)
	if err != nil {
		return nil, err
	}
	m.recall(plan, sourceID, appID, around.names)

	text, _, err := renderCompose(detail.Compose, place, plan.answers())
	if err != nil {
		return nil, err
	}
	plan.Access, err = accessOf(text, place, around.drives)
	return plan, err
}

// appAccess lists what an app may do here when nothing is changed
func (m *Manager) appAccess(detail *Detail) []Access {
	place := m.place()
	text, _, err := renderCompose(detail.Compose, place, Answers{Name: projectName(detail.Folder)})
	if err != nil {
		return []Access{}
	}
	access, _ := accessOf(text, place, nil)
	return access
}

// accessOf lists what an app with this compose file may do
func accessOf(content string, place Place, drives []string) ([]Access, error) {
	p, err := openProject(content)
	if err != nil {
		return nil, err
	}
	return p.access(place.DataDir, drives), nil
}

/* ---------- Answers of an earlier install ---------- */

// answersKey is where the answers of an app that is gone are kept
func answersKey(sourceID string, appID string) string {
	return "answers/" + sourceID + "/" + appID
}

// memory is what is kept of an app whose data stays on this server
type memory struct {
	Answers
	Volumes []string `json:",omitempty"` //Docker volumes it kept data in
}

// remember keeps the answers of an app whose data stays on this server. The
// database in that data only opens with the password it was made with
func (m *Manager) remember(sourceID string, appID string, answers Answers, volumes []string) {
	if err := m.opts.Store.Write(tableName, answersKey(sourceID, appID), memory{Answers: answers, Volumes: volumes}); err != nil {
		m.opts.Log("Unable to keep the settings of "+appID, err)
	}
}

// volumesOf names the volumes Docker keeps for a stack
func (m *Manager) volumesOf(name string) []string {
	if p := m.openStack(name); p != nil {
		return p.ownVolumes(name)
	}
	return []string{}
}

// forget drops them
func (m *Manager) forget(sourceID string, appID string) {
	m.opts.Store.Delete(tableName, answersKey(sourceID, appID))
}

// holdsData reports whether a folder holds the data of just this app: its own
// one below AppData, or one an administrator chose somewhere else
func holdsData(dataDir string, folder string) bool {
	if within(dataDir, folder) {
		return ownFolder(dataDir, folder) != "" && hasData(folder)
	}
	return !inSystemFolder(folder) && !insideDocker(folder) && hasData(folder)
}

// inUse reports whether an installed copy of an app works on one of the folders
// or volumes
func (m *Manager) inUse(sourceID string, appID string, folders []string, volumes []string) bool {
	stacks, err := m.opts.Engine.Stacks()
	if err != nil {
		return true
	}
	for _, stack := range stacks {
		record, ok := m.record(stack)
		if !ok || record.Source != sourceID || record.App != appID {
			continue
		}
		p := m.openStack(stack)
		if p == nil {
			return true
		}
		for _, source := range p.hostFolders() {
			for _, folder := range folders {
				if within(source, folder) || within(folder, source) {
					return true
				}
			}
		}
		for _, volume := range p.volumes(stack) {
			for _, wanted := range volumes {
				if volume.name == wanted {
					return true
				}
			}
		}
	}
	return false
}

// keptVolumes returns the volumes of an earlier install that a new one can meet
// again. Those named after its project only if that name is free
func (m *Manager) keptVolumes(old memory, taken map[string]bool) []string {
	results := []string{}
	if len(old.Volumes) == 0 {
		return results
	}
	existing, err := m.opts.Engine.Volumes()
	if err != nil {
		m.opts.Log("Unable to list the Docker volumes", err)
		return results
	}
	there := map[string]bool{}
	for _, name := range existing {
		there[name] = true
	}
	for _, volume := range old.Volumes {
		if there[volume] && !(strings.HasPrefix(volume, old.Name+"_") && taken[old.Name]) {
			results = append(results, volume)
		}
	}
	return results
}

// recall fills in the answers of an earlier install if its data is still there.
// The data of a copy that is still installed belongs to that copy alone. taken
// holds the project names in use
func (m *Manager) recall(plan *Plan, sourceID string, appID string, taken map[string]bool) {
	key := answersKey(sourceID, appID)
	answers := memory{}
	if !m.opts.Store.KeyExists(tableName, key) || m.opts.Store.Read(tableName, key, &answers) != nil {
		return
	}
	kept := []string{}
	for _, folder := range answers.Folders {
		if holdsData(m.DataFolder(), folder) {
			kept = append(kept, folder)
		}
	}
	volumes := m.keptVolumes(answers, taken)
	if len(kept)+len(volumes) == 0 || m.inUse(sourceID, appID, kept, volumes) {
		return
	}
	plan.Remembered = true
	//Compose names volumes after the project, so only the old name finds them
	for _, volume := range volumes {
		if strings.HasPrefix(volume, answers.Name+"_") && validProjectName(answers.Name) {
			plan.Name = answers.Name
		}
	}
	for i, field := range plan.Folders {
		if value, ok := answers.Folders[field.Key]; ok {
			plan.Folders[i].Value = value
			plan.Folders[i].HasData = within(m.DataFolder(), value) && hasData(value)
		}
	}
	for i, field := range plan.Settings {
		if value, ok := answers.Environment[field.Key]; ok {
			plan.Settings[i].Value = value
			plan.Settings[i].Secret = field.Secret && value == field.Value
		}
	}
}
