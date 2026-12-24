package arozad

import (
	"encoding/base64"
	"encoding/json"
	"net"
	"strconv"
	"strings"

	"imuslab.com/arozos/mod/auth/arozad/ldapserver"
)

/*
	joincode.go

	A join code holds everything another ArozOS needs: where the directory
	is, how to recognise it, and a service account made for that server. The
	password in it is replaced while joining, so a code works once.
*/

const (
	joinCodePrefix = "AROZAD1-"
	maxJoinCode    = 8 << 10
	maxAddresses   = 16
)

type joinCode struct {
	Domain      string   `json:"d"`
	Addresses   []string `json:"a"` //host:port of the encrypted port
	Fingerprint string   `json:"f"` //Of the certificate authority
	Service     string   `json:"s"`
	Password    string   `json:"p"`
}

func (c joinCode) String() string {
	content, _ := json.Marshal(c)
	return joinCodePrefix + base64.RawURLEncoding.EncodeToString(content)
}

func parseJoinCode(text string) (joinCode, error) {
	bad := problem("badcode", "This is not a valid join code. Copy all of it from the other server.")
	//Mail programs like to break long lines
	text = strings.Join(strings.Fields(text), "")
	encoded, ok := strings.CutPrefix(text, joinCodePrefix)
	if !ok || len(text) > maxJoinCode {
		return joinCode{}, bad
	}
	content, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return joinCode{}, bad
	}
	var c joinCode
	if json.Unmarshal(content, &c) != nil || !validDomain(c.Domain) || !validServiceName(c.Service) || c.Password == "" || !validFingerprint(c.Fingerprint) {
		return joinCode{}, bad
	}
	if c.Addresses, err = checkAddresses(c.Addresses); err != nil {
		return joinCode{}, bad
	}
	return c, nil
}

func validFingerprint(text string) bool {
	if len(text) != 64 {
		return false
	}
	for _, r := range text {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}

// checkAddresses checks a list of host:port and adds the usual port to hosts
// without one
func checkAddresses(list []string) ([]string, error) {
	out := []string{}
	for _, address := range list {
		address = strings.TrimSpace(address)
		if address == "" {
			continue
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			host, port = strings.Trim(address, "[]"), strconv.Itoa(DefaultSecurePort)
		}
		number, err := strconv.Atoi(port)
		if host == "" || !validAddress(host) || err != nil || number < 1 || number > 65535 {
			return nil, problem("badaddress", "{address} is not a valid address", "address", address)
		}
		out = append(out, net.JoinHostPort(host, port))
	}
	if len(out) == 0 || len(out) > maxAddresses {
		return nil, problem("addresscount", "Enter at least one address of the directory server")
	}
	return out, nil
}

// reachableAt lists the addresses other servers may try. It needs m.mu.
func (m *Manager) reachableAt() []string {
	port := strconv.Itoa(m.settings.SecurePort)
	list := []string{}
	if m.settings.Address != "" {
		list = append(list, net.JoinHostPort(m.settings.Address, port))
	}
	for _, ip := range localAddresses() {
		if ip != m.settings.Address && len(list) < maxAddresses {
			list = append(list, net.JoinHostPort(ip, port))
		}
	}
	if len(list) == 0 {
		//Without any network only this computer can join, as in tests
		list = append(list, net.JoinHostPort("127.0.0.1", port))
	}
	return list
}

// NewJoinCode makes the code another ArozOS joins with
func (m *Manager) NewJoinCode(name string) (string, error) {
	s, password, err := m.addService(name, KindServer)
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.certs == nil {
		return "", problem("notrunning", "Turn on the directory server first")
	}
	return joinCode{
		Domain:      m.settings.Domain,
		Addresses:   m.reachableAt(),
		Fingerprint: fingerprint(m.certs.authority),
		Service:     s.Name,
		Password:    password,
	}.String(), nil
}

// NewApp makes a service account for an app and returns what to fill in
func (m *Manager) NewApp(name string) (dn, password string, err error) {
	s, password, err := m.addService(name, KindApp)
	if err != nil {
		return "", "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return serviceName(baseName(m.settings.Domain), s.Name).String(), password, nil
}

// ReachableAt lists the hosts and ports of this directory server
func (m *Manager) ReachableAt() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.reachableAt()
}

func (c joinCode) serviceDN() ldapserver.DN {
	return serviceName(baseName(c.Domain), c.Service)
}
