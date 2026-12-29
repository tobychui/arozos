package mcp

/*
	manager.go

	Connections to the servers. Each user has their own connection to a
	server, also to a global one, because servers may keep state in a session.
	Connections and lists of tools are kept for a few minutes, as an agent
	asks for them with every message.
*/

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/database"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/netguard"
)

const (
	// ConnectTimeout is how long signing on and listing the tools may take.
	ConnectTimeout = 30 * time.Second
	// CallTimeout is how long a tool may take when the caller sets no time.
	CallTimeout = 120 * time.Second
	// MaxCallTimeout is the longest time a caller can set.
	MaxCallTimeout = time.Hour

	toolsetTimeout  = 20 * time.Second
	toolsFresh      = 5 * time.Minute
	failureFresh    = 20 * time.Second
	idleTimeout     = 10 * time.Minute
	maxFunctionName = 64
)

// Options sets up a Manager.
type Options struct {
	Database *database.Database
	Table    string                     //table of the database, "mcp" when empty
	KeyDir   string                     //folder of the encryption key
	IsAdmin  func(username string) bool //asked again every time
	Version  string                     //version of ArozOS
}

// Manager keeps the servers and the connections to them.
type Manager struct {
	db      *database.Database
	table   string
	box     *secretBox
	isAdmin func(username string) bool
	version string
	now     func() time.Time

	mu sync.Mutex //the lists in the database

	connMu sync.Mutex
	conns  map[connKey]*connection
	sweep  *time.Timer
}

type connKey struct {
	username string
	server   string
}

type connection struct {
	client      *Client
	fingerprint string
	used        time.Time //guarded by connMu
	running     int       //guarded by connMu

	reading  chan struct{} //holds one entry while the tools are read
	tools    []Tool
	skipped  int
	toolsAt  time.Time
	failed   *Error
	failedAt time.Time
}

// NewManager opens the list of servers.
func NewManager(opt Options) (*Manager, error) {
	if opt.Database == nil || opt.IsAdmin == nil {
		return nil, errors.New("the MCP manager needs a database and a way to tell administrators")
	}
	table := opt.Table
	if table == "" {
		table = "mcp"
	}
	if err := opt.Database.NewTable(table); err != nil {
		return nil, err
	}
	box, err := loadSecretBox(filepath.Clean(opt.KeyDir))
	if err != nil {
		return nil, err
	}
	return &Manager{
		db:      opt.Database,
		table:   table,
		box:     box,
		isAdmin: opt.IsAdmin,
		version: opt.Version,
		now:     time.Now,
		conns:   map[connKey]*connection{},
	}, nil
}

// Close ends all connections.
func (m *Manager) Close() {
	m.connMu.Lock()
	defer m.connMu.Unlock()
	if m.sweep != nil {
		m.sweep.Stop()
		m.sweep = nil
	}
	for key, conn := range m.conns {
		delete(m.conns, key)
		conn.close()
	}
}

func (c *connection) close() {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		c.client.Close(ctx)
	}()
}

// newClient prepares a client for a server. Only a server that an
// administrator is responsible for may be on the local network.
func (m *Manager) newClient(server *record, owner string, allowLAN bool) (*Client, error) {
	keys, err := m.openSecret(server, owner)
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{
		DialContext:         netguard.Dialer(&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}, allowLAN),
		ForceAttemptHTTP2:   true,
		TLSHandshakeTimeout: 15 * time.Second,
		MaxIdleConns:        4,
		IdleConnTimeout:     90 * time.Second,
	}
	if allowLAN {
		//A proxy would make the connection itself, past the check of the address
		transport.Proxy = http.ProxyFromEnvironment
	}
	return NewClient(ClientOptions{URL: server.URL, Headers: keys.headers(), Transport: transport, Version: m.version}), nil
}

func (m *Manager) allowLAN(username string, owner string) bool {
	return owner == "" || m.isAdmin(username)
}

// connection returns the connection of a user to a server and marks it as in
// use until release is called.
func (m *Manager) connection(username string, id string) (*connection, *record, error) {
	m.mu.Lock()
	server, owner, err := m.find(username, id)
	m.mu.Unlock()
	if err != nil {
		return nil, nil, err
	}
	allowLAN := m.allowLAN(username, owner)
	fingerprint := server.fingerprint(allowLAN)
	key := connKey{username: username, server: id}

	m.connMu.Lock()
	defer m.connMu.Unlock()
	conn := m.conns[key]
	if conn != nil && conn.fingerprint != fingerprint {
		delete(m.conns, key)
		conn.close()
		conn = nil
	}
	if conn == nil {
		client, err := m.newClient(server, owner, allowLAN)
		if err != nil {
			return nil, nil, err
		}
		conn = &connection{client: client, fingerprint: fingerprint, reading: make(chan struct{}, 1)}
		m.conns[key] = conn
		if m.sweep == nil {
			m.sweep = time.AfterFunc(time.Minute, m.closeIdle)
		}
	}
	conn.running++
	conn.used = m.now()
	return conn, server, nil
}

func (m *Manager) release(conn *connection) {
	m.connMu.Lock()
	defer m.connMu.Unlock()
	conn.running--
	conn.used = m.now()
}

func (m *Manager) closeIdle() {
	m.connMu.Lock()
	defer m.connMu.Unlock()
	for key, conn := range m.conns {
		if conn.running == 0 && m.now().Sub(conn.used) > idleTimeout {
			delete(m.conns, key)
			conn.close()
		}
	}
	if len(m.conns) > 0 {
		m.sweep = time.AfterFunc(time.Minute, m.closeIdle)
	} else {
		m.sweep = nil
	}
}

// dropConnections ends connections: of one user or of everybody (""), to one
// server or to all ("").
func (m *Manager) dropConnections(username string, id string) {
	m.connMu.Lock()
	defer m.connMu.Unlock()
	for key, conn := range m.conns {
		if (username == "" || key.username == username) && (id == "" || key.server == id) {
			delete(m.conns, key)
			conn.close()
		}
	}
}

// load reads the tools of the server unless the list is fresh. patient also
// asks a server again that did not answer a moment ago.
func (c *connection) load(ctx context.Context, now func() time.Time, patient bool, again bool) ([]Tool, int, error) {
	select {
	case c.reading <- struct{}{}:
		defer func() { <-c.reading }()
	case <-ctx.Done():
		return nil, 0, describe(ctx.Err())
	}
	if !again && !c.toolsAt.IsZero() && now().Sub(c.toolsAt) < toolsFresh {
		return c.tools, c.skipped, nil
	}
	if !patient && c.failed != nil && now().Sub(c.failedAt) < failureFresh {
		return nil, 0, c.failed
	}
	tools, skipped, err := c.client.ListTools(ctx)
	if err != nil {
		failure := describe(err)
		if failure.Code != CodeStopped {
			c.failed, c.failedAt = failure, now()
		}
		return nil, 0, failure
	}
	c.tools, c.skipped, c.toolsAt, c.failed = tools, skipped, now(), nil
	return tools, skipped, nil
}

// Tools returns the tools of a server.
func (m *Manager) Tools(ctx context.Context, username string, id string) ([]Tool, error) {
	conn, _, err := m.connection(username, id)
	if err != nil {
		return nil, err
	}
	defer m.release(conn)
	ctx, cancel := context.WithTimeout(ctx, ConnectTimeout)
	defer cancel()
	tools, _, err := conn.load(ctx, m.now, true, false)
	return tools, err
}

// Call runs a tool of a server. The context has to have a deadline of its
// own, or the call ends after CallTimeout.
func (m *Manager) Call(ctx context.Context, username string, id string, tool string, args json.RawMessage, onProgress ProgressFunc) (*CallResult, error) {
	conn, server, err := m.connection(username, id)
	if err != nil {
		return nil, err
	}
	defer m.release(conn)
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, CallTimeout)
		defer cancel()
	}

	//The list says which arguments the server wants to see in headers
	tools, _, err := conn.load(ctx, m.now, true, false)
	if err != nil {
		return nil, err
	}
	if !hasTool(tools, tool) {
		if tools, _, err = conn.load(ctx, m.now, true, true); err != nil {
			return nil, err
		}
		if !hasTool(tools, tool) {
			return nil, &Error{Code: CodeNotFound, Message: "The server \"" + server.Name + "\" has no tool \"" + clip(tool, 80) + "\""}
		}
	}

	result, err := conn.client.CallTool(ctx, tool, args, onProgress)
	var rpc *RPCError
	if errors.As(err, &rpc) && rpc.Code == codeHeaderMismatch {
		//The tool changed since the list was read, and it did not run yet
		if _, _, err := conn.load(ctx, m.now, true, true); err != nil {
			return nil, err
		}
		result, err = conn.client.CallTool(ctx, tool, args, onProgress)
	}
	if err != nil {
		return nil, describe(err)
	}
	return result, nil
}

func hasTool(tools []Tool, name string) bool {
	for i := range tools {
		if tools[i].Name == name {
			return true
		}
	}
	return false
}

// TestResult is what a server answered to a test.
type TestResult struct {
	Server       ServerInfo `json:"server"`
	Protocol     string     `json:"protocol"`
	Instructions string     `json:"instructions,omitempty"`
	Tools        []Tool     `json:"tools"`
	Skipped      int        `json:"skipped"`
	Milliseconds int64      `json:"ms"`
}

// Test signs on to a server and lists its tools: a saved one when only the id
// is given, else one with settings that are not saved yet.
func (m *Manager) Test(ctx context.Context, username string, input ServerInput) (*TestResult, error) {
	ctx, cancel := context.WithTimeout(ctx, ConnectTimeout)
	defer cancel()

	m.mu.Lock()
	var server *record
	var owner string
	var err error
	saved := input.ID != "" && input.URL == ""
	if saved {
		server, owner, err = m.find(username, input.ID)
	} else {
		input.Name = firstOf(input.Name, "server") //nobody has to name it before the test
		server, owner, err = m.prepare(username, input)
	}
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}

	client, err := m.newClient(server, owner, m.allowLAN(username, owner))
	if err != nil {
		return nil, err
	}
	defer func() {
		(&connection{client: client}).close()
	}()
	started := time.Now()
	tools, skipped, err := client.ListTools(ctx)
	if err != nil {
		failure := describe(err)
		logger.PrintAndLog("MCP", "Test of the server \""+server.Name+"\" by "+username+" failed", err)
		var moved *MovedError
		if errors.As(err, &moved) && (owner != "" || m.isAdmin(username)) {
			failure.Message += ": " + clip(moved.Location, 300)
		}
		return nil, failure
	}
	if saved {
		//A server that failed a moment ago is asked again right away
		m.dropConnections(username, server.ID)
	}
	return &TestResult{
		Server:       client.Info(),
		Protocol:     client.Protocol(),
		Instructions: client.Instructions(),
		Tools:        tools,
		Skipped:      skipped,
		Milliseconds: time.Since(started).Milliseconds(),
	}, nil
}

// Function is a tool in the form a model gets, with a name that is unique
// among the tools of all servers.
type Function struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`

	Server     string `json:"server"` //id
	ServerName string `json:"serverName"`
	Tool       string `json:"tool"`
	Title      string `json:"title"`
	ReadOnly   bool   `json:"readOnly"` //says the server, see Tool.ReadOnly
}

// Failure is a server whose tools could not be read.
type Failure struct {
	Server string `json:"server"`
	Name   string `json:"name"`
	Code   string `json:"code"`
	Error  string `json:"error"`
}

// ServerHint is what a server says about how to use it.
type ServerHint struct {
	Server       string `json:"server"`
	Name         string `json:"name"`
	Instructions string `json:"instructions"`
}

// Toolset is the tools of several servers in one list.
type Toolset struct {
	Functions []Function
	Failed    []Failure
	Hints     []ServerHint
}

// Toolset reads the tools of the given servers at the same time. With ids nil
// it takes the servers the user switched on. A server that does not answer is
// reported in Failed and does not keep the others from being used.
func (m *Manager) Toolset(ctx context.Context, username string, ids []string) (*Toolset, error) {
	servers, err := m.List(username)
	if err != nil {
		return nil, err
	}
	byID := map[string]Server{}
	wanted := []string{}
	for _, server := range servers {
		byID[server.ID] = server
		if ids == nil && server.Enabled {
			wanted = append(wanted, server.ID)
		}
	}
	seen := map[string]bool{}
	out := &Toolset{Functions: []Function{}, Failed: []Failure{}, Hints: []ServerHint{}}
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		if _, ok := byID[id]; !ok {
			out.Failed = append(out.Failed, Failure{Server: clip(id, 40), Name: clip(id, 40), Code: CodeNotFound, Error: "This server is no longer there"})
			continue
		}
		wanted = append(wanted, id)
	}

	ctx, cancel := context.WithTimeout(ctx, toolsetTimeout)
	defer cancel()
	type answer struct {
		tools []Tool
		hint  string
		err   error
	}
	answers := make([]answer, len(wanted))
	var group sync.WaitGroup
	for i, id := range wanted {
		group.Add(1)
		go func(i int, id string) {
			defer group.Done()
			conn, _, err := m.connection(username, id)
			if err != nil {
				answers[i].err = err
				return
			}
			defer m.release(conn)
			answers[i].tools, _, answers[i].err = conn.load(ctx, m.now, false, false)
			answers[i].hint = conn.client.Instructions()
		}(i, id)
	}
	group.Wait()

	names := map[string]bool{}
	for i, id := range wanted {
		server := byID[id]
		if err := answers[i].err; err != nil {
			failure := describe(err)
			out.Failed = append(out.Failed, Failure{Server: id, Name: server.Name, Code: failure.Code, Error: failure.Message})
			continue
		}
		if answers[i].hint != "" {
			out.Hints = append(out.Hints, ServerHint{Server: id, Name: server.Name, Instructions: answers[i].hint})
		}
		for _, tool := range answers[i].tools {
			name := functionName(id, tool.Name, names)
			names[name] = true
			description := firstOf(tool.Description, tool.Title, tool.Name)
			out.Functions = append(out.Functions, Function{
				Name:        name,
				Description: description,
				Parameters:  functionSchema(tool.InputSchema),
				Server:      id,
				ServerName:  server.Name,
				Tool:        tool.Name,
				Title:       firstOf(tool.Title, tool.Name),
				ReadOnly:    tool.ReadOnly(),
			})
		}
	}
	return out, nil
}

// functionName builds a name every model accepts: letters, digits, "_" and
// "-", at most 64 of them.
func functionName(server string, tool string, taken map[string]bool) string {
	clean := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			return r
		}
		return '_'
	}, tool)
	name := server + "__" + clean
	if len(name) <= maxFunctionName && !taken[name] {
		return name
	}
	sum := sha256.Sum256([]byte(server + "\x00" + tool))
	mark := "_" + hex.EncodeToString(sum[:4])
	return clipBytes(name, maxFunctionName-len(mark)) + mark
}

// functionSchema makes a schema fit for the AI servers, which want an object
// and some of which refuse "$schema".
func functionSchema(raw json.RawMessage) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return json.RawMessage(`{"type":"object","properties":{}}`)
	}
	delete(fields, "$schema")
	fields["type"] = json.RawMessage(`"object"`)
	if _, ok := fields["properties"]; !ok {
		fields["properties"] = json.RawMessage(`{}`)
	}
	out, err := json.Marshal(fields)
	if err != nil {
		return raw
	}
	return out
}
