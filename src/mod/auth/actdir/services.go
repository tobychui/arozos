package actdir

import (
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"imuslab.com/arozos/mod/auth/actdir/ldapserver"
	"imuslab.com/arozos/mod/info/logger"
)

/*
	services.go

	Service accounts: the apps and the joined servers that may read the
	directory. They are not users and cannot sign in anywhere else.
*/

const (
	keyService = "service/"

	KindApp    = "app"    //Uses the name and password it was given
	KindServer = "server" //A joined ArozOS, which changes its password itself

	//joinCodeLife is how long a join code works
	joinCodeLife = 24 * time.Hour

	//How often the last use is written down
	lastUsedStep = 10 * time.Minute

	maxServiceName = 64
	maxServices    = 200
)

// service is one record of the table
type service struct {
	Name     string    `json:"name"`
	Kind     string    `json:"kind"`
	Hash     string    `json:"hash"`
	Created  time.Time `json:"created"`
	Expires  time.Time `json:"expires"` //Of a join code nobody used yet, else zero
	LastUsed time.Time `json:"lastUsed"`
	LastIP   string    `json:"lastIP"`
}

// ServiceView is what the settings page may know
type ServiceView struct {
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	DN       string `json:"dn"`
	Created  int64  `json:"created"`
	Expires  int64  `json:"expires"`  //0 unless it is an unused join code
	LastUsed int64  `json:"lastUsed"` //0 for never
	LastIP   string `json:"lastIP"`
}

func (m *Manager) loadServices() error {
	return readAll(m.opt.Database, keyService, func(_ string, s service) {
		m.services[ldapserver.Fold(s.Name)] = &s
	})
}

func validServiceName(name string) bool {
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > maxServiceName || strings.TrimSpace(name) != name {
		return false
	}
	for _, r := range name {
		if !unicode.IsPrint(r) || r == '/' {
			return false
		}
	}
	return ldapserver.Fold(name) != ""
}

// addService makes a service account and returns its password, which cannot
// be read again
func (m *Manager) addService(name, kind string) (*service, string, error) {
	name = strings.TrimSpace(name)
	if !validServiceName(name) {
		return nil, "", problem("servicename", "Give it a name of up to 64 letters, numbers and spaces")
	}
	if kind != KindApp && kind != KindServer {
		return nil, "", problem("servicekind", "Unknown kind of service account")
	}
	password, err := newServicePassword()
	if err != nil {
		return nil, "", err
	}
	s := &service{Name: name, Kind: kind, Hash: hashServicePassword(password), Created: now()}
	if kind == KindServer {
		s.Expires = now().Add(joinCodeLife)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.settings.Enabled {
		return nil, "", problem("notrunning", "Turn on the directory server first")
	}
	m.dropExpired()
	if m.services[ldapserver.Fold(name)] != nil {
		return nil, "", problem("servicetaken", "There is already one called {name}", "name", name)
	}
	if len(m.services) >= maxServices {
		return nil, "", problem("servicemany", "There are too many service accounts, remove some first")
	}
	if err := m.saveService(s); err != nil {
		return nil, "", err
	}
	return s, password, nil
}

// saveService needs m.mu
func (m *Manager) saveService(s *service) error {
	key := ldapserver.Fold(s.Name)
	if err := m.opt.Database.Write(table, keyService+key, *s); err != nil {
		return err
	}
	m.services[key] = s
	return nil
}

// dropExpired removes join codes nobody used in time. It needs m.mu.
func (m *Manager) dropExpired() {
	for key, s := range m.services {
		if !s.Expires.IsZero() && now().After(s.Expires) {
			delete(m.services, key)
			m.opt.Database.Delete(table, keyService+key)
		}
	}
}

// RemoveService withdraws a service account and ends its connections
func (m *Manager) RemoveService(name string) error {
	key := ldapserver.Fold(name)
	m.mu.Lock()
	if m.services[key] == nil {
		m.mu.Unlock()
		return problem("servicegone", "There is no service account called {name}", "name", name)
	}
	if err := m.opt.Database.Delete(table, keyService+key); err != nil {
		m.mu.Unlock()
		return err
	}
	delete(m.services, key)
	m.mu.Unlock()
	m.disconnect(func(who *identity) bool { return who.service == key })
	return nil
}

// Services lists the service accounts, newest first
func (m *Manager) Services() []ServiceView {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dropExpired()
	base := baseName(m.settings.Domain)
	views := []ServiceView{}
	for _, s := range m.services {
		view := ServiceView{Name: s.Name, Kind: s.Kind, DN: serviceName(base, s.Name).String(), Created: s.Created.Unix(), LastIP: s.LastIP}
		if !s.Expires.IsZero() {
			view.Expires = s.Expires.Unix()
		}
		if !s.LastUsed.IsZero() {
			view.LastUsed = s.LastUsed.Unix()
		}
		views = append(views, view)
	}
	sort.Slice(views, func(i, j int) bool {
		if views[i].Created != views[j].Created {
			return views[i].Created > views[j].Created
		}
		return views[i].Name < views[j].Name
	})
	return views
}

// signInService checks the password of a service account and returns its key
// and kind
func (m *Manager) signInService(name, password, ip string) (key, kind string, ok bool) {
	key = ldapserver.Fold(name)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dropExpired()
	s := m.services[key]
	if s == nil || !sameHash(s.Hash, hashServicePassword(password)) {
		return "", "", false
	}
	if t := now(); t.Sub(s.LastUsed) > lastUsedStep || s.LastIP != ip {
		s.LastUsed, s.LastIP = t, ip
		if err := m.saveService(s); err != nil {
			logger.PrintAndLog(logTitle, "Could not write down the use of "+s.Name, err)
		}
	}
	return key, s.Kind, true
}

func (m *Manager) hasService(key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.services[key] != nil
}

// changeServicePassword lets a joined server replace the password of its join
// code, which makes the code worthless
func (m *Manager) changeServicePassword(key, oldPassword, newPassword string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.services[key]
	if s == nil || s.Kind != KindServer {
		return ldapserver.Errorf(ldapserver.CodeInsufficientAccess, "the password of this account cannot be changed")
	}
	if !sameHash(s.Hash, hashServicePassword(oldPassword)) {
		return ldapserver.Errorf(ldapserver.CodeInvalidCredentials, "the old password is wrong")
	}
	if len(newPassword) < servicePasswordLength {
		return ldapserver.Errorf(ldapserver.CodeUnwillingToPerform, "the new password is too short")
	}
	changed := *s
	changed.Hash = hashServicePassword(newPassword)
	changed.Expires = time.Time{}
	return m.saveService(&changed)
}
