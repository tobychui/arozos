// Package actdir shares the accounts of one ArozOS server with other servers
// and apps. A server is one of three things:
//
//   - on its own, which is the default,
//   - a directory server: its users and permission groups can be read over
//     LDAP, and passwords checked, by whoever holds a service account
//     (directory.go, services.go, certificate.go; the protocol itself is in
//     package ldapserver),
//   - joined to a directory server: people of the directory sign in here with
//     the name and password they have there (member.go, client.go).
//
// See README.md for how the parts work together.
package actdir

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/auth/actdir/ldapserver"
	"imuslab.com/arozos/mod/database"
	"imuslab.com/arozos/mod/info/logger"
)

// The name people know this package by. It is part of what they read or type;
// the code, the endpoints and the files on disk are called actdir.
const (
	ProductName    = "ArozAD"
	domainSuffix   = ".arozad" //Of the domain suggested for a directory
	joinCodePrefix = "AROZAD1-"
)

const (
	logTitle = ProductName
	table    = "actdir"

	keyServer = "server"
	keyMember = "member"

	DefaultPlainPort  = 389
	DefaultSecurePort = 636
)

// Group is a permission group of this server
type Group struct {
	Name  string `json:"name"`
	Admin bool   `json:"admin"`
}

// Accounts is the account system of this server
type Accounts interface {
	ListUsers() []string
	UserExists(username string) bool
	//CheckPassword decides like the login page does
	CheckPassword(username, password string) bool
	ChangePassword(username, password string) error
	Email(username string) string
	Groups(username string) []string
	ListGroups() []Group

	//The rest is for accounts copied from a directory
	PasswordHash(username string) string
	SetPasswordHash(username, hash string) error
	SetGroups(username string, groups []string) error
	DeleteUser(username string) error
	//HasFiles reports whether an account of this name left files behind
	HasFiles(username string) bool
}

// Option connects the manager to the rest of the system
type Option struct {
	Accounts Accounts
	Database *database.Database
	Folder   string //For the certificate and the key that seals passwords
	HostName string //Suggested as the name of the directory

	//AllowIP applies the login IP rules, LogSignIn fills the connection log
	AllowIP   func(ip string) bool
	LogSignIn func(username, ip string, ok bool)

	//ClusterOrigin names the cluster member that decides the logins of this
	//server, or is "" when this server decides itself
	ClusterOrigin func() string

	//CurrentUser returns who made a web request
	CurrentUser func(w http.ResponseWriter, r *http.Request) string
}

// Problem is an error the settings page can show in the user's language
type Problem struct {
	Key  string
	Text string
	Args map[string]string
}

func (p *Problem) Error() string {
	text := p.Text
	for name, value := range p.Args {
		text = strings.ReplaceAll(text, "{"+name+"}", value)
	}
	return text
}

func problem(key, text string, args ...string) *Problem {
	p := &Problem{Key: key, Text: text, Args: map[string]string{}}
	for i := 0; i+1 < len(args); i += 2 {
		p.Args[args[i]] = args[i+1]
	}
	return p
}

// ServerSettings is how this server offers its directory
type ServerSettings struct {
	Enabled    bool   `json:"enabled"`
	Domain     string `json:"domain"`     //home.example is dc=home,dc=example
	Address    string `json:"address"`    //How others reach this server, "" for its IP addresses
	PlainPort  int    `json:"plainPort"`  //0 leaves it closed
	SecurePort int    `json:"securePort"` //0 leaves it closed
	AllowPlain bool   `json:"allowPlain"` //Accept passwords without encryption
}

// Manager is the directory, or the membership in one, of this server
type Manager struct {
	opt    Option
	sealer *sealer
	ids    *idBook

	setting sync.Mutex //Held while the settings change, one at a time

	mu        sync.Mutex //Guards everything below
	settings  ServerSettings
	server    *ldapserver.Server
	lastError *Problem
	directory *directory
	services  map[string]*service //By folded name
	certs     *certificates

	member *member
}

// New loads the settings and starts what was left on
func New(opt Option) (*Manager, error) {
	if opt.Accounts == nil || opt.Database == nil {
		return nil, errors.New("actdir: accounts and database are required")
	}
	if err := opt.Database.NewTable(table); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(opt.Folder, 0700); err != nil {
		return nil, err
	}
	sealer, err := loadSealer(opt.Folder)
	if err != nil {
		return nil, err
	}
	m := &Manager{opt: opt, sealer: sealer, services: map[string]*service{}}
	if m.ids, err = loadIDs(opt.Database); err != nil {
		return nil, err
	}
	m.settings = ServerSettings{Domain: suggestDomain(opt.HostName), PlainPort: DefaultPlainPort, SecurePort: DefaultSecurePort}
	if opt.Database.KeyExists(table, keyServer) {
		if err := opt.Database.Read(table, keyServer, &m.settings); err != nil {
			return nil, err
		}
	}
	if err := m.loadServices(); err != nil {
		return nil, err
	}
	if m.member, err = loadMember(m); err != nil {
		return nil, err
	}
	if m.settings.Enabled {
		m.mu.Lock()
		if err := m.start(); err != nil {
			//The choice is kept: the port may be free again at the next boot
			logger.PrintAndLog(logTitle, "The directory server could not start", err)
		}
		m.mu.Unlock()
	}
	return m, nil
}

// Close stops the directory server and the background work
func (m *Manager) Close() {
	m.member.close()
	m.mu.Lock()
	server := m.server
	m.server = nil
	m.mu.Unlock()
	if server != nil {
		server.Close()
	}
}

// suggestDomain turns the name of a host into a domain, "My NAS" to my-nas
// and the suffix
func suggestDomain(host string) string {
	var label strings.Builder
	for _, r := range strings.ToLower(host) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			label.WriteRune(r)
		} else if label.Len() > 0 && !strings.HasSuffix(label.String(), "-") {
			label.WriteByte('-')
		}
	}
	name := label.String()
	if len(name) > 40 {
		name = name[:40]
	}
	if name = strings.Trim(name, "-"); name == "" {
		name = "home"
	}
	return name + domainSuffix
}

// validDomain checks a domain of the usual letters, digits and hyphens
func validDomain(domain string) bool {
	if len(domain) > 200 {
		return false
	}
	labels := strings.Split(domain, ".")
	if len(labels) > 10 {
		return false
	}
	for _, label := range labels {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, r := range label {
			if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
				return false
			}
		}
	}
	return true
}

// baseName is the name everything in the directory lies below
func baseName(domain string) ldapserver.DN {
	name := ldapserver.DN{}
	for _, label := range strings.Split(domain, ".") {
		name = append(name, ldapserver.RDN{{Type: "dc", Value: label}})
	}
	return name
}

// validAddress accepts a host name or an IP address, without a port
func validAddress(address string) bool {
	if address == "" || net.ParseIP(address) != nil {
		return true
	}
	return validDomain(strings.ToLower(address))
}

func (s ServerSettings) check() *Problem {
	if !validDomain(s.Domain) {
		return problem("domain", "The directory name may only have letters, numbers and hyphens, with dots between the parts")
	}
	if !validAddress(s.Address) {
		return problem("address", "The address has to be a host name or an IP address, without a port")
	}
	for _, port := range []int{s.PlainPort, s.SecurePort} {
		if port < 0 || port > 65535 {
			return problem("port", "A port is a number from 1 to 65535")
		}
	}
	if s.SecurePort == 0 {
		//Joined servers and join codes need it
		return problem("secureport", "The encrypted port cannot be left out")
	}
	if s.PlainPort == s.SecurePort {
		return problem("sameport", "The two ports have to be different")
	}
	return nil
}

// SetServer saves the settings and starts, restarts or stops the server
func (m *Manager) SetServer(s ServerSettings) error {
	s.Domain = strings.ToLower(strings.TrimSpace(s.Domain))
	s.Address = strings.TrimSpace(s.Address)
	if p := s.check(); p != nil {
		return p
	}
	if s.Enabled {
		//Two servers that ask each other would never come to an answer
		if m.member.joined() {
			return problem("joined", "This server is joined to a directory and cannot offer one itself")
		}
	}
	m.setting.Lock()
	defer m.setting.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.opt.Database.Write(table, keyServer, s); err != nil {
		return err
	}
	m.settings = s
	m.stop()
	if !s.Enabled {
		return nil
	}
	return m.start()
}

// Server returns the settings, whether the server runs, and why not
func (m *Manager) Server() (settings ServerSettings, running bool, lastError *Problem) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings, m.server != nil, m.lastError
}

func (m *Manager) offering() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings.Enabled
}

// stop needs m.mu
func (m *Manager) stop() {
	if m.server != nil {
		//Close waits for requests, which may need m.mu to finish
		server := m.server
		m.server = nil
		m.mu.Unlock()
		server.Close()
		m.mu.Lock()
	}
	m.directory = nil
	m.lastError = nil
}

// start needs m.mu
func (m *Manager) start() error {
	fail := func(p *Problem) error {
		m.lastError = p
		return p
	}
	certs, err := loadCertificates(m.opt.Folder, m.settings.Domain, m.settings.Address)
	if err != nil {
		return fail(problem("certificate", "The certificate could not be made: {reason}", "reason", err.Error()))
	}
	m.certs = certs
	m.directory = newDirectory(m, baseName(m.settings.Domain))

	type opened struct {
		listener net.Listener
		implicit bool
	}
	listeners := []opened{}
	for _, one := range []struct {
		port     int
		implicit bool
	}{{m.settings.SecurePort, true}, {m.settings.PlainPort, false}} {
		if one.port == 0 {
			continue
		}
		listener, err := net.Listen("tcp", net.JoinHostPort(listenHost, fmt.Sprint(one.port)))
		if err != nil {
			for _, o := range listeners {
				o.listener.Close()
			}
			port := fmt.Sprint(one.port)
			if errors.Is(err, os.ErrPermission) {
				return fail(problem("portdenied", "ArozOS may not open port {port}. On Linux, ports below 1024 need root; choose a higher one otherwise.", "port", port))
			}
			return fail(problem("portbusy", "Port {port} cannot be opened: {reason}", "port", port, "reason", err.Error()))
		}
		listeners = append(listeners, opened{listener, one.implicit})
	}

	m.server = ldapserver.New(ldapserver.Config{
		Backend:    m.directory,
		BaseDN:     m.directory.base.String(),
		TLS:        certs.config(),
		AllowPlain: m.settings.AllowPlain,
		AllowIP:    m.opt.AllowIP,
		Log:        func(message string, err error) { logger.PrintAndLog(logTitle, message, err) },
	})
	for _, o := range listeners {
		go m.server.Serve(o.listener, o.implicit)
	}
	logger.PrintAndLog(logTitle, "Directory "+m.settings.Domain+" is available", nil)
	return nil
}

// Certificate returns the certificate apps have to trust, as PEM
func (m *Manager) Certificate() ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.certs == nil {
		return nil, problem("notrunning", "Turn on the directory server first")
	}
	return m.certs.authorityPEM(), nil
}

// disconnect ends the sessions of somebody on the directory server
func (m *Manager) disconnect(match func(who *identity) bool) {
	m.mu.Lock()
	server := m.server
	m.mu.Unlock()
	if server != nil {
		server.Disconnect(func(who ldapserver.Identity) bool {
			i, ok := who.(*identity)
			return ok && match(i)
		})
	}
}

// PasswordChanged is told about every changed password of this server
func (m *Manager) PasswordChanged(username string) {
	m.disconnect(func(who *identity) bool { return who.username == username && !who.changing.Load() })
}

// AccountRemoved is told about every removed account of this server
func (m *Manager) AccountRemoved(username string) {
	//Somebody who gets the name later is not the same person
	m.ids.forget(kindUser, username)
	m.refresh()
	m.disconnect(func(who *identity) bool { return who.username == username })
	m.member.accountRemoved(username)
}

// refresh makes the directory read the accounts again
func (m *Manager) refresh() {
	m.mu.Lock()
	d := m.directory
	m.mu.Unlock()
	if d != nil {
		d.refresh()
	}
}

// readAll reads every value below a prefix of the table
func readAll[T any](db *database.Database, prefix string, use func(key string, value T)) error {
	rows, err := db.ListTableWithPrefix(table, prefix)
	if err != nil {
		return err
	}
	for _, row := range rows {
		var value T
		if err := json.Unmarshal(row[1], &value); err != nil {
			logger.PrintAndLog(logTitle, "Skipped the damaged record "+string(row[0]), err)
			continue
		}
		use(strings.TrimPrefix(string(row[0]), prefix), value)
	}
	return nil
}

var now = time.Now

// listenHost is empty for every address of this computer
var listenHost = ""
