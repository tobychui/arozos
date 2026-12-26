package appstore

import (
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

/*
	render.go

	Turns the compose file of a store into one that runs on this server without
	the store: names, variables, ports, folders and settings filled in and the
	x-casaos blocks taken out.

	Stores are written for CasaOS, which keeps the files of its apps in /DATA
	and sets a few variables ($PUID, $PGID, $TZ, $AppID, ...).
*/

const (
	storeDataPath = "/DATA"   //The data folder of CasaOS
	appDataFolder = "AppData" //In it, one folder per app
	maxNameLength = 50
)

var projectNameRegex = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

// Place is what this server puts in for the variables and folders of a store
type Place struct {
	DataDir  string //Absolute path that stands in for /DATA
	TimeZone string
	UserID   int
	GroupID  int
}

// Answers are the choices of an administrator in the install dialog. A key that
// is missing keeps what the store suggests
type Answers struct {
	Name        string
	Ports       map[string]string //By portEntry.key: on this server, "" to not publish it
	Folders     map[string]string //By mountEntry.key: on this server, "" to leave it out
	Environment map[string]string //By envEntry.key
	Web         WebPage
	Groups      []string //Permission groups that see the app, empty for everyone
}

// WebPage is where the page of an app is
type WebPage struct {
	Port   int    //On this server, 0 for an app without a page
	Path   string //Starts with a slash
	Secure bool   //https
}

// Problem is a reason why an app cannot be installed as asked
type Problem struct {
	Code   string
	Detail string
	By     string //Who is in the way, for a port
}

// projectName makes a valid compose project name, which must be lower case
func projectName(wanted string) string {
	var b strings.Builder
	for _, c := range strings.ToLower(strings.TrimSpace(wanted)) {
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' {
			b.WriteRune(c)
		} else {
			b.WriteRune('-')
		}
	}
	name := strings.TrimLeft(b.String(), "-_")
	if len(name) > maxNameLength {
		name = name[:maxNameLength]
	}
	if name = strings.TrimRight(name, "-_"); name == "" {
		return "app"
	}
	return name
}

func validProjectName(name string) bool {
	return len(name) <= maxNameLength && projectNameRegex.MatchString(name)
}

// variables are the ones CasaOS sets for its apps
func (place Place) variables(name string) map[string]string {
	return map[string]string{
		"PUID":            strconv.Itoa(place.UserID),
		"PGID":            strconv.Itoa(place.GroupID),
		"TZ":              place.TimeZone,
		"AppID":           name,
		"DefaultUserName": "admin",
		"DefaultPassword": "casaos",
	}
}

// hostPath maps a folder of the store to this server: /DATA is the data folder,
// and a relative path belongs to the app. Others stay as they are
func (place Place) hostPath(source string, name string) string {
	if strings.HasPrefix(source, ".") {
		source = path.Join(storeDataPath, appDataFolder, name, path.Join("/", source))
	}
	if !strings.HasPrefix(source, "/") {
		return source
	}
	source = path.Clean(source)
	if source == storeDataPath {
		return place.DataDir
	}
	if rest, ok := strings.CutPrefix(source, storeDataPath+"/"); ok {
		return filepath.Join(place.DataDir, filepath.FromSlash(rest))
	}
	return source
}

// samePorts lists settings that hold the port an app listens on, for apps that
// need it to be the same inside and outside the container: qBittorrent refuses
// its page when the browser asks for another port than its own, and tells other
// clients to connect to the port it listens on
var samePorts = []struct {
	image    string //Part of the image name
	variable string
	port     string //When the variable is empty
}{
	{"qbittorrent", "WEBUI_PORT", "8080"},
	{"qbittorrent", "TORRENTING_PORT", "6881"},
}

// keepSamePorts changes the port in the container along with the one outside
func (p *project) keepSamePorts(environment []*envEntry, ports []*portEntry, before map[string]string) {
	images := map[string]string{}
	for _, service := range p.services {
		images[service.name] = strings.ToLower(mapText(service.node, "image"))
	}
	for _, rule := range samePorts {
		for _, setting := range environment {
			if setting.name != rule.variable || !strings.Contains(images[setting.service], rule.image) {
				continue
			}
			inside := setting.value
			if inside == "" {
				inside = rule.port
			}
			outside := ""
			for _, port := range ports {
				if port.service == setting.service && port.target == inside && port.published != before[port.key] {
					outside = port.published
				}
			}
			if _, _, ok := portRange(outside); !ok {
				continue
			}
			for _, port := range ports {
				if port.service == setting.service && port.target == inside && port.published == outside {
					port.change(outside, outside)
				}
			}
			setting.change(outside)
		}
	}
}

// renderCompose fills the answers into the compose file of a store
func renderCompose(content string, place Place, answers Answers) (string, []Problem, error) {
	p, err := openProject(content)
	if err != nil {
		return "", nil, err
	}
	problems := []Problem{}
	name := answers.Name
	if !validProjectName(name) {
		return "", []Problem{{Code: "name", Detail: name}}, nil
	}
	setText(p.root, "name", name)
	p.substitute(place.variables(name))

	ports := p.ports()
	before := map[string]string{}
	for _, port := range ports {
		before[port.key] = port.published
	}
	published := []*portEntry{}
	for _, port := range ports {
		answer, given := answers.Ports[port.key]
		answer = strings.ReplaceAll(answer, " ", "")
		if given && answer == "" {
			removeItem(port.list, port.item)
			continue
		}
		published = append(published, port)
		if !given || answer == port.published {
			continue
		}
		first, last, ok := portRange(answer)
		from, to, _ := portRange(port.target)
		if !ok || last-first != to-from {
			problems = append(problems, Problem{Code: "badport", Detail: answer})
			continue
		}
		port.change(answer, port.target)
	}

	for _, mount := range p.mounts() {
		if mount.pipe {
			continue
		}
		source := place.hostPath(mount.source, name)
		if answer, given := answers.Folders[mount.key]; given {
			if source = strings.TrimSpace(answer); source == "" {
				removeItem(mount.list, mount.item)
				continue
			}
			if strings.ContainsAny(source, "\x00\r\n") || (source != mount.source && !filepath.IsAbs(source)) {
				problems = append(problems, Problem{Code: "badfolder", Detail: source})
				continue
			}
		}
		if source != mount.source {
			mount.change(source)
		}
	}

	environment := p.environment()
	untouched := []*envEntry{}
	for _, setting := range environment {
		if answer, given := answers.Environment[setting.key]; given && answer != setting.shown() {
			setting.change(answer)
			continue
		}
		untouched = append(untouched, setting)
	}
	p.keepSamePorts(untouched, published, before)

	p.removeStoreBlocks()
	p.removeEmptyLists()
	text, err := p.text()
	return text, problems, err
}

// removeEmptyLists drops ports and volumes that lost their last item
func (p *project) removeEmptyLists() {
	for _, service := range p.services {
		for _, key := range []string{"ports", "volumes"} {
			if list := mapValue(service.node, key); list != nil && list.Kind == yaml.SequenceNode && len(list.Content) == 0 {
				removeKey(service.node, key)
			}
		}
	}
}
