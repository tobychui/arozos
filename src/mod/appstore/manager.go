// Package appstore lists the Docker apps of CasaOS compatible app stores, so an
// administrator can browse and install them in Container Apps.
//
// A store ("source") is a zip file at a web address. The package downloads it,
// keeps the last good copy and answers what is in it. To install an app it
// turns the store's compose file into one for this server (project.go,
// render.go, ports.go), lists what the app may do here (risk.go, plan.go) and
// runs it as a compose stack in a background job (install.go, jobs.go).
//
// It knows nothing about ArozOS users or the Docker CLI: the core passes in
// what it needs through Options, like it does for mod/appproxy.
//
// Nothing is downloaded unasked. The lists are only updated when an
// administrator says so, or every night once they turned that on.
//
// PROPOSAL.md holds the plan for the parts that are not built yet.
package appstore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"imuslab.com/arozos/mod/netguard"
)

const (
	tableName    = "appstore"
	keySources   = "sources"
	keySettings  = "settings"
	maxSources   = 50
	maxURLLength = 2048
)

// Store is the part of the system database the manager needs
type Store interface {
	NewTable(tableName string) error
	KeyExists(tableName string, key string) bool
	Read(tableName string, key string, assignee interface{}) error
	Write(tableName string, key string, value interface{}) error
	Delete(tableName string, key string) error
}

// Options wires the manager into the host application
type Options struct {
	Store Store

	//DataDir keeps the downloaded stores and pictures. It is a cache: a store
	//that is missing here is downloaded again
	DataDir string

	//Available reports whether this host can run apps from a store
	Available func() bool

	//Architecture is the one of the Docker engine, "" when not known
	Architecture func() string

	//ValidateToken checks the CSRF token of a request that changes something
	ValidateToken func(w http.ResponseWriter, r *http.Request) bool

	//Engine runs the apps. Only used while Available
	Engine Engine

	//DefaultDataFolder is suggested for the data of apps, as an absolute path
	DefaultDataFolder string

	//Drives returns the folders of the local drives of ArozOS
	Drives func() []string

	//HostPath turns a virtual path into the folder on this server, for the
	//user of the request
	HostPath func(w http.ResponseWriter, r *http.Request, virtualPath string) (string, error)

	//User returns the name of the user of a request
	User func(w http.ResponseWriter, r *http.Request) string

	//TimeZone is the name of the time zone of this server, "" when not known
	TimeZone func() string

	//ReservedPorts are the ports of ArozOS, with a name for each
	ReservedPorts func() map[int]string

	//Publish adds an app to Container Apps, Unpublish takes it away, and
	//Published returns its slug there, or ""
	Publish   func(listing Listing) error
	Unpublish func(stack string)
	Published func(stack string) string

	//Log receives operational messages
	Log func(message string, err error)
}

// Settings are the choices of the administrator
type Settings struct {
	//AutoRefresh downloads changed app lists every night. Off by default
	AutoRefresh bool

	//DataFolder holds the data of apps. Empty until the first install
	DataFolder string
}

// Source is one app store
type Source struct {
	ID         string
	URL        string
	Enabled    bool
	Name       Text   //From the store, or a preset name until it was downloaded
	Maintainer string //From the store

	ETag         string //Of the copy on disk, to ask only for changes
	LastModified string
	CheckedAt    int64 //Last attempt, 0 for never
	UpdatedAt    int64 //Last time the content changed
	Apps         int
	Skipped      int
	ErrorCode    string //Why the last attempt failed, "" when it did not
	ErrorDetail  string
}

// Presets are the stores of a new installation
var Presets = []Source{
	{URL: "https://casaos-appstore.paodayag.dev/linuxserver.zip", Enabled: true, Name: Text{"en_us": "LinuxServer"}},
	{URL: "https://casaos-appstore.paodayag.dev/coolstore.zip", Enabled: true, Name: Text{"en_us": "Coolstore"}},
}

// refreshState is a download in progress
type refreshState struct {
	received atomic.Int64
	ctx      context.Context
	cancel   context.CancelFunc
}

// Manager owns the sources and their catalogues
type Manager struct {
	opts Options

	mu         sync.Mutex
	sources    []*Source
	settings   Settings
	refreshing map[string]*refreshState

	//Catalogues are read from disk when first asked for
	catalogueMu sync.Mutex
	catalogues  map[string]*Catalogue

	//files is held for reading while a store zip is open and for writing
	//while one is replaced, which Windows refuses for a file in use
	files sync.RWMutex

	images *imageCache

	installMu sync.Mutex //Held while an install is checked and written down

	jobMu    sync.Mutex
	jobs     []*job
	jobCount int

	//transportFor returns the transport for a host; replaced in tests, like the
	//two below
	transportFor  func(ctx context.Context, host string) http.RoundTripper
	portListening func(port int, protocol string) bool
	settleTime    time.Duration //Wait before looking at a new app's containers
}

// NewManager loads the saved sources, or starts with the presets
func NewManager(opts Options) (*Manager, error) {
	if opts.Store == nil {
		return nil, errors.New("appstore: a store is required")
	}
	if opts.DataDir == "" {
		return nil, errors.New("appstore: a data folder is required")
	}
	if opts.Engine == nil {
		return nil, errors.New("appstore: an engine is required")
	}
	if opts.Available == nil {
		opts.Available = func() bool { return false }
	}
	if opts.Architecture == nil {
		opts.Architecture = func() string { return "" }
	}
	if opts.ValidateToken == nil {
		opts.ValidateToken = func(http.ResponseWriter, *http.Request) bool { return false }
	}
	if opts.Log == nil {
		opts.Log = func(string, error) {}
	}
	if opts.Drives == nil {
		opts.Drives = func() []string { return nil }
	}
	if opts.HostPath == nil {
		opts.HostPath = func(http.ResponseWriter, *http.Request, string) (string, error) {
			return "", errors.New("Folder not found")
		}
	}
	if opts.User == nil {
		opts.User = func(http.ResponseWriter, *http.Request) string { return "" }
	}
	if opts.TimeZone == nil {
		opts.TimeZone = func() string { return "" }
	}
	if opts.ReservedPorts == nil {
		opts.ReservedPorts = func() map[int]string { return nil }
	}
	if opts.Publish == nil {
		opts.Publish = func(Listing) error { return nil }
	}
	if opts.Unpublish == nil {
		opts.Unpublish = func(string) {}
	}
	if opts.Published == nil {
		opts.Published = func(string) string { return "" }
	}
	if err := opts.Store.NewTable(tableName); err != nil {
		return nil, err
	}

	m := &Manager{
		opts:         opts,
		refreshing:   map[string]*refreshState{},
		catalogues:   map[string]*Catalogue{},
		images:       newImageCache(filepath.Join(opts.DataDir, "images"), newTransport(false)),
		transportFor: transportFor,

		portListening: portListening,
		settleTime:    5 * time.Second,
	}
	if opts.Store.KeyExists(tableName, keySettings) {
		if err := opts.Store.Read(tableName, keySettings, &m.settings); err != nil {
			opts.Log("Unable to read the app store settings, using the defaults", err)
			m.settings = Settings{}
		}
	}
	if opts.Store.KeyExists(tableName, keySources) {
		if err := opts.Store.Read(tableName, keySources, &m.sources); err != nil {
			return nil, err
		}
	} else {
		for _, preset := range Presets {
			source := preset
			source.ID = sourceID(source.URL)
			m.sources = append(m.sources, &source)
		}
	}
	return m, nil
}

// newTransport returns a transport that refuses the local network unless
// allowPrivate is set
func newTransport(allowPrivate bool) *http.Transport {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Transport{
		DialContext:           netguard.Dialer(dialer, allowPrivate),
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
		IdleConnTimeout:       60 * time.Second,
		MaxIdleConnsPerHost:   4,
	}
}

// transportFor lets an administrator use a store on their own network by its
// address, while a public store cannot redirect the server into that network
func transportFor(ctx context.Context, host string) http.RoundTripper {
	_, err := netguard.ResolvePublic(ctx, "tcp", host)
	var blocked *netguard.BlockedAddressError
	return newTransport(errors.As(err, &blocked))
}

// sourceID names a source by its address, so the same one cannot exist twice
func sourceID(address string) string {
	sum := sha256.Sum256([]byte(address))
	return hex.EncodeToString(sum[:8])
}

// normalizeURL checks the address of a store
func normalizeURL(address string) (string, error) {
	address = strings.TrimSpace(address)
	if address == "" || len(address) > maxURLLength {
		return "", errors.New("Enter the web address of a store")
	}
	u, err := url.Parse(address)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", errors.New("The address must start with https:// or http://")
	}
	if u.User != nil {
		return "", errors.New("The address must not contain a user name or password")
	}
	u.Fragment = ""
	u.Host = strings.ToLower(u.Host)
	return u.String(), nil
}

// zipPath is where the last good copy of a source is kept
func (m *Manager) zipPath(id string) string {
	return filepath.Join(m.opts.DataDir, id+".zip")
}

// saveSources writes the source list. The caller holds mu
func (m *Manager) saveSources() error {
	return m.opts.Store.Write(tableName, keySources, m.sources)
}

// find returns a source by id, or nil. The caller holds mu
func (m *Manager) find(id string) *Source {
	for _, source := range m.sources {
		if source.ID == id {
			return source
		}
	}
	return nil
}

// Sources returns a copy of every source in the order they were added
func (m *Manager) Sources() []Source {
	m.mu.Lock()
	defer m.mu.Unlock()
	results := make([]Source, 0, len(m.sources))
	for _, source := range m.sources {
		results = append(results, *source)
	}
	return results
}

// Settings returns the current settings
func (m *Manager) Settings() Settings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings
}

// SetSettings saves new settings
func (m *Manager) SetSettings(settings Settings) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.opts.Store.Write(tableName, keySettings, settings); err != nil {
		return err
	}
	m.settings = settings
	return nil
}

// AddSource adds a store by its address and returns its id. It is not
// downloaded yet, see StartRefresh
func (m *Manager) AddSource(address string) (string, error) {
	address, err := normalizeURL(address)
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	source := &Source{ID: sourceID(address), URL: address, Enabled: true}
	if m.find(source.ID) != nil {
		return "", errors.New("This store is already in the list")
	}
	if len(m.sources) >= maxSources {
		return "", errors.New("There are too many stores in the list")
	}
	m.sources = append(m.sources, source)
	if err := m.saveSources(); err != nil {
		m.sources = m.sources[:len(m.sources)-1]
		return "", err
	}
	return source.ID, nil
}

// RemoveSource forgets a store and its downloaded copy
func (m *Manager) RemoveSource(id string) error {
	m.mu.Lock()
	source := m.find(id)
	if source == nil {
		m.mu.Unlock()
		return errors.New("Store not found")
	}
	previous := m.sources
	m.sources = make([]*Source, 0, len(previous))
	for _, other := range previous {
		if other != source {
			m.sources = append(m.sources, other)
		}
	}
	if err := m.saveSources(); err != nil {
		m.sources = previous
		m.mu.Unlock()
		return err
	}
	if state := m.refreshing[id]; state != nil {
		state.cancel()
		delete(m.refreshing, id)
	}
	m.mu.Unlock()

	m.dropCatalogue(id)
	m.files.Lock()
	defer m.files.Unlock()
	if err := os.Remove(m.zipPath(id)); err != nil && !os.IsNotExist(err) {
		m.opts.Log("Unable to delete the copy of a removed app store", err)
	}
	return nil
}

// EnableSource shows or hides the apps of a store. Its copy is kept
func (m *Manager) EnableSource(id string, enabled bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	source := m.find(id)
	if source == nil {
		return errors.New("Store not found")
	}
	previous := source.Enabled
	source.Enabled = enabled
	if err := m.saveSources(); err != nil {
		source.Enabled = previous
		return err
	}
	return nil
}

// dropCatalogue forgets the parsed copy of a source
func (m *Manager) dropCatalogue(id string) {
	m.catalogueMu.Lock()
	defer m.catalogueMu.Unlock()
	delete(m.catalogues, id)
}

// catalogue returns the content of a source, reading it from disk the first
// time. It is nil when the source was never downloaded
func (m *Manager) catalogue(id string) *Catalogue {
	m.catalogueMu.Lock()
	defer m.catalogueMu.Unlock()
	if catalogue := m.catalogues[id]; catalogue != nil {
		return catalogue
	}
	m.files.RLock()
	defer m.files.RUnlock()
	if _, err := os.Stat(m.zipPath(id)); err != nil {
		return nil
	}
	catalogue, err := ReadCatalogue(m.zipPath(id))
	if err != nil {
		m.opts.Log("Unable to read the copy of app store "+id, err)
		return nil
	}
	m.catalogues[id] = catalogue
	return catalogue
}

// enabledSource returns a copy of a source that is switched on
func (m *Manager) enabledSource(id string) (Source, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	source := m.find(id)
	if source == nil || !source.Enabled {
		return Source{}, false
	}
	return *source, true
}

// app returns an app of an enabled source with its catalogue
func (m *Manager) app(sourceID string, appID string) (*Catalogue, *App, error) {
	if _, ok := m.enabledSource(sourceID); !ok {
		return nil, nil, errors.New("Store not found")
	}
	catalogue := m.catalogue(sourceID)
	if catalogue == nil {
		return nil, nil, errors.New("This store has not been downloaded yet")
	}
	app := catalogue.App(appID)
	if app == nil {
		return nil, nil, errors.New("App not found")
	}
	return catalogue, app, nil
}

// Detail returns the page of one app
func (m *Manager) Detail(sourceID string, appID string) (*Detail, error) {
	catalogue, app, err := m.app(sourceID, appID)
	if err != nil {
		return nil, err
	}
	m.files.RLock()
	defer m.files.RUnlock()
	return catalogue.ReadDetail(m.zipPath(sourceID), app)
}
