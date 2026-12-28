package mcp

/*
	registry.go

	The list of servers in the system database:

	  global           the servers of everybody
	  user/<username>  the servers of one user, and which servers they
	                   switched on or off

	Keys are sealed (secretbox.go) and never handed out again.
*/

import (
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// ScopeGlobal is a server an administrator added for everybody.
	ScopeGlobal = "global"
	// ScopePrivate is a server only its owner can use.
	ScopePrivate = "private"

	// AuthNone, AuthBearer and AuthHeaders are the ways to sign in to a server.
	AuthNone    = "none"
	AuthBearer  = "bearer"
	AuthHeaders = "headers"

	maxServers     = 50
	maxName        = 80
	maxDescription = 400
	maxURL         = 2000
	maxSecret      = 8192
	maxHeaders     = 10
	maxID          = 24

	globalKey  = "global"
	userPrefix = "user/"
)

// record is a server as it is stored.
type record struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	URL         string `json:"url"`
	Auth        string `json:"auth"`
	Secret      string `json:"secret,omitempty"` //sealed JSON of a secret
	DefaultOn   bool   `json:"defaultOn,omitempty"`
	Created     int64  `json:"created"`
	Updated     int64  `json:"updated"`
}

// secret is what a server wants to see before it answers.
type secret struct {
	Token   string            `json:"token,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

type globalList struct {
	Servers []*record `json:"servers"`
}

type userList struct {
	Servers []*record       `json:"servers"`
	Choice  map[string]bool `json:"choice"` //by server id, only what the user picked
}

// Server is a server as a user sees it. The fields below Enabled are only set
// for somebody who may change it.
type Server struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Scope       string `json:"scope"`
	Enabled     bool   `json:"enabled"`

	Editable  bool     `json:"editable"`
	URL       string   `json:"url,omitempty"`
	Auth      string   `json:"auth,omitempty"`
	HasSecret bool     `json:"hasSecret,omitempty"`
	Headers   []string `json:"headers,omitempty"` //names only
	DefaultOn bool     `json:"defaultOn,omitempty"`
	Updated   int64    `json:"updated,omitempty"`
}

// HeaderInput is a header to send. An empty value keeps the saved one.
type HeaderInput struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// ServerInput is a server somebody adds or changes.
type ServerInput struct {
	ID          string        `json:"id"` //empty for a new one
	Scope       string        `json:"scope"`
	Name        string        `json:"name"`
	Description string        `json:"description"`
	URL         string        `json:"url"`
	Auth        string        `json:"auth"`
	Token       string        `json:"token"` //empty keeps the saved one
	Headers     []HeaderInput `json:"headers"`
	DefaultOn   bool          `json:"defaultOn"` //global servers: on for everybody who did not choose
}

func (m *Manager) loadGlobal() (*globalList, error) {
	list := &globalList{}
	if m.db.KeyExists(m.table, globalKey) {
		if err := m.db.Read(m.table, globalKey, list); err != nil {
			return nil, &Error{Code: CodeInternal, Message: "The list of MCP servers cannot be read", Err: err}
		}
	}
	return list, nil
}

func (m *Manager) loadUser(username string) (*userList, error) {
	list := &userList{}
	if m.db.KeyExists(m.table, userPrefix+username) {
		if err := m.db.Read(m.table, userPrefix+username, list); err != nil {
			return nil, &Error{Code: CodeInternal, Message: "The list of MCP servers cannot be read", Err: err}
		}
	}
	if list.Choice == nil {
		list.Choice = map[string]bool{}
	}
	return list, nil
}

func (m *Manager) write(key string, value interface{}) error {
	if err := m.db.Write(m.table, key, value); err != nil {
		return &Error{Code: CodeInternal, Message: "The list of MCP servers cannot be saved", Err: err}
	}
	return nil
}

func enabled(list *userList, server *record, scope string) bool {
	if choice, ok := list.Choice[server.ID]; ok {
		return choice
	}
	return scope == ScopePrivate || server.DefaultOn
}

func (m *Manager) view(server *record, scope string, on bool, editable bool, owner string) Server {
	out := Server{ID: server.ID, Name: server.Name, Description: server.Description, Scope: scope, Enabled: on, Editable: editable}
	if editable {
		out.URL = server.URL
		out.Auth = server.Auth
		out.HasSecret = server.Secret != ""
		out.DefaultOn = server.DefaultOn
		out.Updated = server.Updated
		if server.Auth == AuthHeaders {
			if keys, err := m.openSecret(server, owner); err == nil {
				for name := range keys.Headers {
					out.Headers = append(out.Headers, name)
				}
				sort.Strings(out.Headers)
			}
		}
	}
	return out
}

// List returns the servers a user can use, the global ones first.
func (m *Manager) List(username string) ([]Server, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	global, err := m.loadGlobal()
	if err != nil {
		return nil, err
	}
	own, err := m.loadUser(username)
	if err != nil {
		return nil, err
	}
	admin := m.isAdmin(username)
	out := []Server{}
	for _, server := range global.Servers {
		out = append(out, m.view(server, ScopeGlobal, enabled(own, server, ScopeGlobal), admin, ""))
	}
	for _, server := range own.Servers {
		out = append(out, m.view(server, ScopePrivate, enabled(own, server, ScopePrivate), true, username))
	}
	return out, nil
}

// find returns a server of a user, its scope and its owner ("" for a global
// one). The caller holds the lock.
func (m *Manager) find(username string, id string) (*record, string, error) {
	own, err := m.loadUser(username)
	if err != nil {
		return nil, "", err
	}
	for _, server := range own.Servers {
		if server.ID == id {
			return server, username, nil
		}
	}
	global, err := m.loadGlobal()
	if err != nil {
		return nil, "", err
	}
	for _, server := range global.Servers {
		if server.ID == id {
			return server, "", nil
		}
	}
	return nil, "", &Error{Code: CodeNotFound, Message: "There is no MCP server \"" + clip(id, 40) + "\""}
}

// SetEnabled switches a server on or off for one user.
func (m *Manager) SetEnabled(username string, id string, on bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, _, err := m.find(username, id); err != nil {
		return err
	}
	own, err := m.loadUser(username)
	if err != nil {
		return err
	}
	own.Choice[id] = on
	return m.write(userPrefix+username, own)
}

// Save adds or changes a server. Global servers are for administrators.
func (m *Manager) Save(username string, input ServerInput) (Server, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	server, owner, err := m.prepare(username, input)
	if err != nil {
		return Server{}, err
	}
	own, err := m.loadUser(username)
	if err != nil {
		return Server{}, err
	}
	if owner == "" {
		global, err := m.loadGlobal()
		if err != nil {
			return Server{}, err
		}
		if global.Servers, err = put(global.Servers, server); err != nil {
			return Server{}, err
		}
		if err := m.write(globalKey, global); err != nil {
			return Server{}, err
		}
		m.dropConnections("", server.ID)
		return m.view(server, ScopeGlobal, enabled(own, server, ScopeGlobal), true, ""), nil
	}
	if own.Servers, err = put(own.Servers, server); err != nil {
		return Server{}, err
	}
	if err := m.write(userPrefix+username, own); err != nil {
		return Server{}, err
	}
	m.dropConnections(username, server.ID)
	return m.view(server, ScopePrivate, enabled(own, server, ScopePrivate), true, username), nil
}

func put(list []*record, server *record) ([]*record, error) {
	for i := range list {
		if list[i].ID == server.ID {
			list[i] = server
			return list, nil
		}
	}
	if len(list) >= maxServers {
		return nil, inputError("There are too many MCP servers, remove one first")
	}
	return append(list, server), nil
}

// Remove deletes a server.
func (m *Manager) Remove(username string, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, owner, err := m.find(username, id)
	if err != nil {
		return err
	}
	if owner == "" {
		if !m.isAdmin(username) {
			return &Error{Code: CodeDenied, Message: "Only administrators may change this server"}
		}
		global, err := m.loadGlobal()
		if err != nil {
			return err
		}
		global.Servers = without(global.Servers, id)
		if err := m.write(globalKey, global); err != nil {
			return err
		}
		m.dropConnections("", id)
		return m.forgetChoices(id)
	}
	own, err := m.loadUser(username)
	if err != nil {
		return err
	}
	own.Servers = without(own.Servers, id)
	delete(own.Choice, id)
	m.dropConnections(username, id)
	return m.write(userPrefix+username, own)
}

func without(list []*record, id string) []*record {
	out := []*record{}
	for _, server := range list {
		if server.ID != id {
			out = append(out, server)
		}
	}
	return out
}

// forgetChoices removes what users picked for a global server that is gone,
// so a new one with the same id starts fresh.
func (m *Manager) forgetChoices(id string) error {
	return m.eachUser(func(username string, list *userList) error {
		if _, ok := list.Choice[id]; !ok {
			return nil
		}
		delete(list.Choice, id)
		return m.write(userPrefix+username, list)
	})
}

func (m *Manager) eachUser(do func(username string, list *userList) error) error {
	entries, err := m.db.ListTableWithPrefix(m.table, userPrefix)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		username := strings.TrimPrefix(string(entry[0]), userPrefix)
		list, err := m.loadUser(username)
		if err != nil {
			continue
		}
		if err := do(username, list); err != nil {
			return err
		}
	}
	return nil
}

// Forget removes everything of a user whose account is gone.
func (m *Manager) Forget(username string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dropConnections(username, "")
	if !m.db.KeyExists(m.table, userPrefix+username) {
		return nil
	}
	return m.db.Delete(m.table, userPrefix+username)
}

// prepare checks the settings of a server and returns the entry to store,
// with its owner ("" for a global one). The caller holds the lock.
func (m *Manager) prepare(username string, input ServerInput) (*record, string, error) {
	now := m.now().Unix()
	server := &record{Created: now}
	owner := username
	var saved secret

	if input.ID != "" {
		old, oldOwner, err := m.find(username, input.ID)
		if err != nil {
			return nil, "", err
		}
		owner = oldOwner
		copied := *old
		server = &copied
		saved, _ = m.openSecret(old, oldOwner)
	} else if input.Scope == ScopeGlobal {
		owner = ""
	} else if input.Scope != ScopePrivate {
		return nil, "", inputError("The scope of the server is not valid")
	}
	if owner == "" && !m.isAdmin(username) {
		return nil, "", &Error{Code: CodeDenied, Message: "Only administrators may change this server"}
	}

	name, err := cleanText(input.Name, maxName, "name")
	if err != nil {
		return nil, "", err
	}
	if name == "" {
		return nil, "", inputError("Give the server a name")
	}
	description, err := cleanText(input.Description, maxDescription, "description")
	if err != nil {
		return nil, "", err
	}
	address, err := checkURL(input.URL)
	if err != nil {
		return nil, "", err
	}
	keys, err := newSecret(input, server.Auth, saved, sameServer(server.URL, address))
	if err != nil {
		return nil, "", err
	}

	if server.ID == "" {
		if server.ID, err = m.newID(name, owner); err != nil {
			return nil, "", err
		}
	}
	server.Name = name
	server.Description = description
	server.URL = address
	server.Auth = input.Auth
	server.DefaultOn = owner == "" && input.DefaultOn
	server.Updated = now
	server.Secret = ""
	if keys.Token != "" || len(keys.Headers) > 0 {
		text, err := json.Marshal(keys)
		if err != nil {
			return nil, "", err
		}
		if server.Secret, err = m.box.seal(string(text), secretOwner(server, owner)); err != nil {
			return nil, "", &Error{Code: CodeInternal, Message: "The key cannot be saved", Err: err}
		}
	}
	return server, owner, nil
}

func secretOwner(server *record, owner string) string {
	return owner + "\x00" + server.ID
}

func (m *Manager) openSecret(server *record, owner string) (secret, error) {
	var keys secret
	if server.Secret == "" {
		return keys, nil
	}
	text, err := m.box.open(server.Secret, secretOwner(server, owner))
	if err != nil {
		return keys, &Error{Code: CodeAuth, Message: "The saved key cannot be read, enter it again", Err: err}
	}
	err = json.Unmarshal([]byte(text), &keys)
	return keys, err
}

// newSecret puts together the key of a server from what was entered and what
// is saved. A saved key is never sent to another server than the one it was
// entered for.
func newSecret(input ServerInput, savedAuth string, saved secret, sameAddress bool) (secret, error) {
	again := inputError("Enter the key again, as the server has another address")
	switch input.Auth {
	case AuthNone:
		return secret{}, nil
	case AuthBearer:
		token := strings.TrimSpace(input.Token)
		if token == "" && savedAuth == AuthBearer && saved.Token != "" {
			if !sameAddress {
				return secret{}, again
			}
			return secret{Token: saved.Token}, nil
		}
		if token == "" {
			return secret{}, inputError("Enter the key of the server")
		}
		if len(token) > maxSecret || !validHeaderValue(token) {
			return secret{}, inputError("The key holds characters that cannot be sent")
		}
		return secret{Token: token}, nil
	case AuthHeaders:
		if len(input.Headers) == 0 {
			return secret{}, inputError("Add a header")
		}
		if len(input.Headers) > maxHeaders {
			return secret{}, inputError("There are too many headers")
		}
		out := secret{Headers: map[string]string{}}
		for _, header := range input.Headers {
			name := http.CanonicalHeaderKey(strings.TrimSpace(header.Name))
			value := strings.TrimSpace(header.Value)
			if !validHeaderName(name) || reservedHeader(name) {
				return secret{}, inputError("The header \"" + clip(name, 60) + "\" cannot be used")
			}
			if _, twice := out.Headers[name]; twice {
				return secret{}, inputError("The header \"" + clip(name, 60) + "\" is there twice")
			}
			if value == "" {
				if savedAuth == AuthHeaders && saved.Headers[name] != "" {
					if !sameAddress {
						return secret{}, again
					}
					value = saved.Headers[name]
				} else {
					return secret{}, inputError("Enter a value for the header \"" + clip(name, 60) + "\"")
				}
			}
			if len(value) > maxSecret || !validHeaderValue(value) {
				return secret{}, inputError("The value of the header \"" + clip(name, 60) + "\" holds characters that cannot be sent")
			}
			out.Headers[name] = value
		}
		return out, nil
	}
	return secret{}, inputError("The way to sign in is not valid")
}

// reservedHeader lists what the protocol or the connection sets itself.
func reservedHeader(name string) bool {
	switch name {
	case "Host", "Content-Type", "Content-Length", "Content-Encoding", "Accept", "Accept-Encoding", "Connection", "Transfer-Encoding",
		"Upgrade", "Te", "Trailer", "Keep-Alive", "Expect", "User-Agent", "Last-Event-Id", "Proxy-Authorization", "Proxy-Connection":
		return true
	}
	return strings.HasPrefix(name, "Mcp-")
}

func (s secret) headers() map[string]string {
	out := map[string]string{}
	if s.Token != "" {
		out["Authorization"] = "Bearer " + s.Token
	}
	for name, value := range s.Headers {
		out[name] = value
	}
	return out
}

func cleanText(text string, limit int, what string) (string, error) {
	text = strings.TrimSpace(text)
	if !utf8.ValidString(text) {
		return "", inputError("The " + what + " is not valid")
	}
	text = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, text)
	if utf8.RuneCountInString(text) > limit {
		return "", inputError("The " + what + " is too long")
	}
	return text, nil
}

func checkURL(address string) (string, error) {
	address = strings.TrimSpace(address)
	if address == "" {
		return "", inputError("Enter the address of the server")
	}
	u, err := url.Parse(address)
	if err != nil || len(address) > maxURL || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", inputError("The address has to start with http:// or https://")
	}
	if u.User != nil {
		return "", inputError("Enter the key in its own field, not in the address")
	}
	u.Fragment = ""
	return u.String(), nil
}

// sameServer tells whether two addresses reach the same server in the same
// way.
func sameServer(a string, b string) bool {
	first, err := url.Parse(a)
	if err != nil {
		return false
	}
	second, err := url.Parse(b)
	if err != nil {
		return false
	}
	return first.Scheme == second.Scheme && strings.EqualFold(first.Host, second.Host)
}

// newID makes the id of a new server from its name. It is unique for every
// user who can see the server, as it goes into the names of its tools.
func (m *Manager) newID(name string, owner string) (string, error) {
	taken := map[string]bool{}
	global, err := m.loadGlobal()
	if err != nil {
		return "", err
	}
	for _, server := range global.Servers {
		taken[server.ID] = true
	}
	if owner == "" {
		err = m.eachUser(func(_ string, list *userList) error {
			for _, server := range list.Servers {
				taken[server.ID] = true
			}
			return nil
		})
	} else {
		var own *userList
		if own, err = m.loadUser(owner); err == nil {
			for _, server := range own.Servers {
				taken[server.ID] = true
			}
		}
	}
	if err != nil {
		return "", err
	}
	base := slug(name)
	id := base
	for n := 2; taken[id]; n++ {
		id = base + "-" + strconv.Itoa(n)
	}
	return id, nil
}

func slug(name string) string {
	var out strings.Builder
	dash := false
	for _, r := range strings.ToLower(name) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			if dash && out.Len() > 0 {
				out.WriteByte('-')
			}
			dash = false
			out.WriteRune(r)
		} else {
			dash = true
		}
		if out.Len() >= maxID {
			break
		}
	}
	if out.Len() == 0 {
		return "server"
	}
	return strings.Trim(clipBytes(out.String(), maxID), "-")
}

func clipBytes(text string, limit int) string {
	if len(text) > limit {
		return text[:limit]
	}
	return text
}

// fingerprint changes with everything a connection depends on.
func (r *record) fingerprint(allowLAN bool) string {
	return r.URL + "\x00" + r.Auth + "\x00" + r.Secret + "\x00" + strconv.FormatBool(allowLAN) + "\x00" + strconv.FormatInt(r.Updated, 10)
}
