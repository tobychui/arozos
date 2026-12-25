package appstore

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

/*
	catalog.go

	Reads a CasaOS compatible store: a zip holding

		<any folder>/store-config.json                (optional)
		<any folder>/Apps/<App>/docker-compose.yml
		<any folder>/Apps/<App>/icon.png, ...         (optional)

	where each compose file carries the store information of its app in an
	x-casaos block. The zip is somebody else's file, so it is never unpacked to
	disk and everything read from it is limited in size and number. An app that
	cannot be read is skipped and counted, the rest of the store still works.
*/

const (
	maxZipEntries   = 200000    //Files in a store zip
	maxApps         = 5000      //Apps in a store
	maxComposeSize  = 1 << 20   //One compose file, unpacked
	maxComposeTotal = 128 << 20 //All compose files of a store, unpacked
	maxConfigSize   = 1 << 20   //store-config.json, unpacked
	maxSkipped      = 100       //Skipped apps remembered with their reason
)

var (
	errNotZip = errors.New("not a zip file")
	errNoApps = errors.New("the zip holds no apps")
	errTooBig = errors.New("file is too large")
)

// Names a compose file may have, the preferred one first
var composeFileNames = []string{"docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"}

var appIDRegex = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,127}$`)

// casaOSPath matches the folders and programs of CasaOS itself. An app that
// mounts one of them only works on CasaOS
var casaOSPath = regexp.MustCompile(`^/(etc|usr|var|run)/([a-z]+/)*casaos`)

// App is one app of a store, with what the list of apps needs
type App struct {
	ID            string //Unique in its store
	Folder        string //Name of its folder below Apps/
	Title         Text
	Tagline       Text
	Category      string
	Version       string
	Developer     string
	Architectures []string //amd64, arm64, arm, 386...; empty when the store does not say
	Icon          string   //As the store wrote it: a URL or a file in the app's folder
	Screenshots   []string
	NeedsCasaOS   bool //Mounts parts of CasaOS, so it cannot work here

	compose string //Name of the compose file in the zip
}

// Skipped is an app that could not be read
type Skipped struct {
	Folder string
	Reason string
}

// Catalogue is the content of one store zip
type Catalogue struct {
	Name         Text
	Maintainer   string
	Apps         []*App
	Skipped      []Skipped
	SkippedCount int

	root string //Folder in the zip that holds Apps/, "" or ending with a slash
	byID map[string]*App
}

// Detail is everything the page of one app shows
type Detail struct {
	*App
	Author       string
	Description  Text
	ReleaseNotes Text
	Tips         []Text
	Website      string
	Repo         string
	Docs         string
	UpdatedOn    string
	Images       []string
	Compose      string //The compose file as the store wrote it
}

// storeBlock is the x-casaos block of a compose file
type storeBlock struct {
	ID            scalar          `yaml:"id"`
	LegacyID      scalar          `yaml:"store_app_id"`
	Title         Text            `yaml:"title"`
	Tagline       Text            `yaml:"tagline"`
	Description   Text            `yaml:"description"`
	ReleaseNotes  Text            `yaml:"release_notes"`
	Category      scalar          `yaml:"category"`
	Version       scalar          `yaml:"version"`
	Developer     scalar          `yaml:"developer"`
	Author        scalar          `yaml:"author"`
	Architectures scalarList      `yaml:"architectures"`
	Icon          scalar          `yaml:"icon"`
	Screenshots   scalarList      `yaml:"screenshot_link"`
	Tips          map[string]Text `yaml:"tips"`
	Website       scalar          `yaml:"website"`
	ProjectURL    scalar          `yaml:"project_url"`
	Repo          scalar          `yaml:"repo"`
	Docs          scalar          `yaml:"docs"`
	UpdatedOn     scalar          `yaml:"update_at"`
}

// volumeSource is the host side of a volume, in the short or the long form
type volumeSource string

// UnmarshalYAML reads "host:container[:mode]" or {source: host, ...}
func (v *volumeSource) UnmarshalYAML(node *yaml.Node) error {
	*v = ""
	node = resolveAlias(node)
	switch node.Kind {
	case yaml.ScalarNode:
		source, _, _ := strings.Cut(scalarValue(node), ":")
		*v = volumeSource(source)
	case yaml.MappingNode:
		for i := 0; i+1 < len(node.Content); i += 2 {
			if resolveAlias(node.Content[i]).Value == "source" {
				*v = volumeSource(scalarValue(resolveAlias(node.Content[i+1])))
			}
		}
	}
	return nil
}

// composeFile is the part of a compose file the store reads
type composeFile struct {
	Name     scalar `yaml:"name"`
	Services map[string]struct {
		Image   scalar         `yaml:"image"`
		Volumes []volumeSource `yaml:"volumes"`
	} `yaml:"services"`
	Store *storeBlock `yaml:"x-casaos"`
}

// parseCompose reads a compose file. Values of an unexpected kind are left
// empty; an error means the file is of no use to the store
func parseCompose(content []byte) (result *composeFile, err error) {
	//The file comes from the internet: a parser bug must not stop the server
	defer func() {
		if r := recover(); r != nil {
			result, err = nil, fmt.Errorf("unreadable compose file: %v", r)
		}
	}()
	file := composeFile{}
	var typeError *yaml.TypeError
	if err := yaml.Unmarshal(content, &file); err != nil && !errors.As(err, &typeError) {
		return nil, err
	}
	if len(file.Services) == 0 {
		return nil, errors.New("no services in the compose file")
	}
	if file.Store == nil {
		return nil, errors.New("no store information (x-casaos) in the compose file")
	}
	return &file, nil
}

// normalizeArchitecture maps the names in use to those of the Docker engine
func normalizeArchitecture(arch string) string {
	arch = strings.ToLower(strings.TrimSpace(arch))
	arch = strings.TrimPrefix(arch, "linux/")
	switch arch {
	case "x86_64", "x86-64", "x64":
		return "amd64"
	case "aarch64", "arm64/v8", "arm64v8", "armv8":
		return "arm64"
	case "armv7", "armv7l", "arm/v7", "arm-v7", "arm-7", "armhf", "armv6", "armv6l", "arm/v6", "arm-6":
		return "arm"
	case "i386", "i686", "x86":
		return "386"
	}
	return arch
}

// RunsOn reports whether the store lists the app for a Docker engine of this
// architecture. An app without a list, or an unknown engine, is not ruled out
func (a *App) RunsOn(arch string) bool {
	arch = normalizeArchitecture(arch)
	if len(a.Architectures) == 0 || arch == "" {
		return true
	}
	for _, supported := range a.Architectures {
		if supported == arch {
			return true
		}
	}
	return false
}

// newApp makes the list record of an app. taken holds the ids already in use
func newApp(folder string, compose string, file *composeFile, taken map[string]*App) *App {
	app := &App{
		Folder:      folder,
		Title:       file.Store.Title,
		Tagline:     file.Store.Tagline,
		Category:    string(file.Store.Category),
		Version:     string(file.Store.Version),
		Developer:   string(file.Store.Developer),
		Icon:        string(file.Store.Icon),
		Screenshots: file.Store.Screenshots,
		compose:     compose,
	}
	if len(app.Title) == 0 {
		app.Title = Text{"en_us": folder}
	}
	seen := map[string]bool{}
	for _, arch := range file.Store.Architectures {
		if arch = normalizeArchitecture(arch); arch != "" && !seen[arch] {
			seen[arch] = true
			app.Architectures = append(app.Architectures, arch)
		}
	}
	for _, service := range file.Services {
		for _, volume := range service.Volumes {
			if casaOSPath.MatchString(string(volume)) {
				app.NeedsCasaOS = true
			}
		}
	}

	//The first usable and free name; ids are promised to stay the same between
	//versions of a store, folder names are not
	for _, candidate := range []string{string(file.Store.ID), string(file.Store.LegacyID), string(file.Name), folder} {
		candidate = strings.ToLower(candidate)
		if _, used := taken[candidate]; !used && appIDRegex.MatchString(candidate) {
			app.ID = candidate
			return app
		}
	}
	sum := sha256.Sum256([]byte(folder))
	app.ID = "app-" + hex.EncodeToString(sum[:8])
	return app
}

// readEntry unpacks one file of the zip, up to limit bytes
func readEntry(file *zip.File, limit int64) ([]byte, error) {
	if file.UncompressedSize64 > uint64(limit) {
		return nil, errTooBig
	}
	reader, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	//The size in the header is only a claim
	content, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(content)) > limit {
		return nil, errTooBig
	}
	return content, nil
}

// splitAppPath splits "<root>Apps/<folder>/<file>" into its parts
func splitAppPath(name string) (root string, folder string, file string, ok bool) {
	parts := strings.Split(name, "/")
	n := len(parts)
	if n < 3 || parts[n-3] != "Apps" || parts[n-2] == "" || parts[n-1] == "" {
		return "", "", "", false
	}
	return strings.TrimSuffix(name, strings.Join(parts[n-3:], "/")), parts[n-2], parts[n-1], true
}

// findApps returns the folder holding Apps/ and the compose file of each app.
// When there is more than one such folder, the topmost one is the store
func findApps(files []*zip.File) (string, map[string]*zip.File) {
	rank := map[string]int{}
	for i, name := range composeFileNames {
		rank[name] = i
	}
	roots := map[string]map[string]*zip.File{}
	for _, file := range files {
		root, folder, name, ok := splitAppPath(file.Name)
		if !ok {
			continue
		}
		order, isCompose := rank[strings.ToLower(name)]
		if !isCompose {
			continue
		}
		if roots[root] == nil {
			roots[root] = map[string]*zip.File{}
		}
		if other := roots[root][folder]; other == nil || order < rank[strings.ToLower(path.Base(other.Name))] {
			roots[root][folder] = file
		}
	}
	names := make([]string, 0, len(roots))
	for root := range roots {
		names = append(names, root)
	}
	sort.Slice(names, func(i, j int) bool {
		a, b := strings.Count(names[i], "/"), strings.Count(names[j], "/")
		if a != b {
			return a < b
		}
		return names[i] < names[j]
	})
	if len(names) == 0 {
		return "", nil
	}
	return names[0], roots[names[0]]
}

// ReadCatalogue reads the store in a zip file
func ReadCatalogue(zipPath string) (*Catalogue, error) {
	archive, err := zip.OpenReader(zipPath)
	if err != nil {
		return nil, errNotZip
	}
	defer archive.Close()
	if len(archive.File) > maxZipEntries {
		return nil, errTooBig
	}

	root, found := findApps(archive.File)
	if len(found) == 0 {
		return nil, errNoApps
	}
	if len(found) > maxApps {
		return nil, errTooBig
	}
	folders := make([]string, 0, len(found))
	for folder := range found {
		folders = append(folders, folder)
	}
	sort.Strings(folders)

	catalogue := &Catalogue{root: root, byID: map[string]*App{}}
	total := 0
	for _, folder := range folders {
		content, err := readEntry(found[folder], maxComposeSize)
		if err != nil {
			catalogue.skip(folder, err)
			continue
		}
		if total += len(content); total > maxComposeTotal {
			return nil, errTooBig
		}
		file, err := parseCompose(content)
		if err != nil {
			catalogue.skip(folder, err)
			continue
		}
		app := newApp(folder, found[folder].Name, file, catalogue.byID)
		catalogue.byID[app.ID] = app
		catalogue.Apps = append(catalogue.Apps, app)
	}
	if len(catalogue.Apps) == 0 {
		return nil, errNoApps
	}

	for _, file := range archive.File {
		if file.Name == root+"store-config.json" {
			catalogue.readConfig(file)
		}
	}
	return catalogue, nil
}

// skip remembers an app that could not be read
func (c *Catalogue) skip(folder string, reason error) {
	c.SkippedCount++
	if len(c.Skipped) < maxSkipped {
		c.Skipped = append(c.Skipped, Skipped{Folder: folder, Reason: clip(reason.Error(), 300)})
	}
}

// readConfig takes the name of the store from its optional store-config.json
func (c *Catalogue) readConfig(file *zip.File) {
	content, err := readEntry(file, maxConfigSize)
	if err != nil {
		return
	}
	config := struct {
		Name       json.RawMessage `json:"name"`
		Maintainer string          `json:"maintainer"`
	}{}
	if json.Unmarshal(content, &config) != nil {
		return
	}
	c.Maintainer = clip(strings.TrimSpace(config.Maintainer), 200)

	//One name, or one per language
	single := ""
	if json.Unmarshal(config.Name, &single) == nil {
		if single = strings.TrimSpace(single); single != "" {
			c.Name = Text{"en_us": clip(single, 200)}
		}
		return
	}
	names := map[string]string{}
	if json.Unmarshal(config.Name, &names) != nil {
		return
	}
	for lang, name := range names {
		if name = strings.TrimSpace(name); name != "" && len(c.Name) < maxTextLanguages {
			if c.Name == nil {
				c.Name = Text{}
			}
			c.Name[languageKey(lang)] = clip(name, 200)
		}
	}
}

// App returns one app of the store, or nil
func (c *Catalogue) App(id string) *App {
	return c.byID[id]
}

// ReadDetail reads the page of an app from the store zip
func (c *Catalogue) ReadDetail(zipPath string, app *App) (*Detail, error) {
	content, err := readZipFile(zipPath, app.compose, maxComposeSize)
	if err != nil {
		return nil, err
	}
	file, err := parseCompose(content)
	if err != nil {
		return nil, err
	}
	block := file.Store
	detail := &Detail{
		App:          app,
		Author:       string(block.Author),
		Description:  block.Description,
		ReleaseNotes: block.ReleaseNotes,
		Website:      webLink(string(block.Website)),
		Repo:         webLink(string(block.Repo)),
		Docs:         webLink(string(block.Docs)),
		UpdatedOn:    string(block.UpdatedOn),
		Compose:      string(content),
	}
	if detail.Website == "" {
		detail.Website = webLink(string(block.ProjectURL))
	}

	//before_install first, whatever other tips there are after it
	tips := make([]string, 0, len(block.Tips))
	for key := range block.Tips {
		tips = append(tips, key)
	}
	sort.Slice(tips, func(i, j int) bool {
		if (tips[i] == "before_install") != (tips[j] == "before_install") {
			return tips[i] == "before_install"
		}
		return tips[i] < tips[j]
	})
	for _, key := range tips {
		if len(block.Tips[key]) > 0 && len(detail.Tips) < maxListItems {
			detail.Tips = append(detail.Tips, block.Tips[key])
		}
	}

	seen := map[string]bool{}
	for _, service := range file.Services {
		if image := string(service.Image); image != "" && !seen[image] {
			seen[image] = true
			detail.Images = append(detail.Images, image)
		}
	}
	sort.Strings(detail.Images)
	return detail, nil
}

// webLink returns a link that is safe to put on a page, or ""
func webLink(link string) string {
	lower := strings.ToLower(link)
	if len(link) > 2048 || strings.ContainsAny(link, " \t\r\n\"'<>`") ||
		(!strings.HasPrefix(lower, "https://") && !strings.HasPrefix(lower, "http://")) {
		return ""
	}
	return link
}

// readZipFile unpacks one file of a zip by its full name
func readZipFile(zipPath string, name string, limit int64) ([]byte, error) {
	archive, err := zip.OpenReader(zipPath)
	if err != nil {
		return nil, err
	}
	defer archive.Close()
	for _, file := range archive.File {
		if file.Name == name {
			return readEntry(file, limit)
		}
	}
	return nil, errors.New("not in the zip: " + strconv.Quote(name))
}
