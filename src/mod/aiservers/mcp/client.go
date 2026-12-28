package mcp

/*
	client.go

	A client for one MCP (Model Context Protocol) server over HTTP. It speaks
	both generations of the protocol:

	  - 2026-07-28 and later: every request stands on its own and says which
	    version and which client it comes from.
	  - 2025-03-26 to 2025-11-25: the connection starts with "initialize" and
	    may get a session id, which every later request carries.

	Connect finds out which one the server speaks. Servers that only run as a
	local program (stdio) and the two-endpoint HTTP+SSE transport of 2024 are
	not supported.

	What a server sends is untrusted: answers, lists, descriptions and
	schemas are limited in size.
*/

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// ModernVersion is the version asked for first.
	ModernVersion = "2026-07-28"

	// LegacyVersion is the newest version that starts with "initialize".
	LegacyVersion = "2025-11-25"

	clientName = "arozos"

	metaVersion      = "io.modelcontextprotocol/protocolVersion"
	metaClientInfo   = "io.modelcontextprotocol/clientInfo"
	metaCapabilities = "io.modelcontextprotocol/clientCapabilities"
	metaServerInfo   = "io.modelcontextprotocol/serverInfo"

	maxResponseSize  = 16 << 20
	maxErrorBody     = 64 << 10
	maxInstructions  = 4000
	maxStateRounds   = 5 //"ask again with this state" answers in a row
	maxStreamResumes = 5
	maxResumeDelay   = 10 * time.Second
)

// discoverTimeout is how long a server may take to answer the first question
// before the older protocol is tried.
var discoverTimeout = 10 * time.Second

// legacyVersions are the versions the client can speak after "initialize".
var legacyVersions = map[string]bool{
	"2025-11-25": true,
	"2025-06-18": true,
	"2025-03-26": true,
}

// JSON-RPC and MCP error codes the client looks at.
const (
	codeMethodNotFound     = -32601
	codeHeaderMismatch     = -32020
	codeMissingCapability  = -32021
	codeUnsupportedVersion = -32022
)

// ClientOptions sets up a Client.
type ClientOptions struct {
	URL       string
	Headers   map[string]string //sent with every request, such as Authorization
	Transport http.RoundTripper //http.DefaultTransport when nil
	Version   string            //version of this program, told to the server
}

// Client is a connection to one MCP server. It may be used by several
// goroutines at once.
type Client struct {
	url     string
	headers map[string]string
	http    *http.Client
	version string
	nextID  atomic.Int64

	connecting sync.Mutex //held while the client finds out how to talk

	mu           sync.RWMutex
	protocol     string //negotiated version, "" before Connect
	modern       bool
	session      string
	generation   int //counts the times the connection was made
	info         ServerInfo
	instructions string
	headerParams map[string][]headerParam //by tool, from the last ListTools
}

// ServerInfo is what a server says about itself.
type ServerInfo struct {
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"`
	Version string `json:"version,omitempty"`
}

// ProgressFunc gets the progress a server reports during a call. It runs on
// the goroutine that made the call.
type ProgressFunc func(progress float64, total float64, message string)

// NewClient prepares a client. Nothing is sent before Connect.
func NewClient(opt ClientOptions) *Client {
	transport := opt.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	return &Client{
		url:     opt.URL,
		headers: opt.Headers,
		version: opt.Version,
		http:    &http.Client{Transport: transport, CheckRedirect: checkRedirect},
	}
}

// checkRedirect follows a redirect only when it stays on the same server and
// keeps the request as it is: the headers may hold a key.
func checkRedirect(req *http.Request, via []*http.Request) error {
	first := via[0]
	if len(via) >= 5 || req.Method != first.Method || req.URL.Host != first.URL.Host || req.URL.Scheme != first.URL.Scheme {
		return &MovedError{Location: req.URL.Redacted()}
	}
	return nil
}

// Info returns what the server said about itself.
func (c *Client) Info() ServerInfo {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.info
}

// Instructions returns the hints of the server on how to use its tools.
func (c *Client) Instructions() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.instructions
}

// Protocol returns the version of the protocol in use, "" before Connect.
func (c *Client) Protocol() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.protocol
}

type connState struct {
	protocol   string
	modern     bool
	session    string
	generation int
}

func (c *Client) state() connState {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return connState{protocol: c.protocol, modern: c.modern, session: c.session, generation: c.generation}
}

// Connect finds out which version the server speaks and signs on. Calling it
// again on a connected client does nothing.
func (c *Client) Connect(ctx context.Context) error {
	return c.connect(ctx, 0)
}

// connect makes the connection unless one newer than the given generation
// exists already.
func (c *Client) connect(ctx context.Context, broken int) error {
	c.connecting.Lock()
	defer c.connecting.Unlock()
	if s := c.state(); s.protocol != "" && s.generation > broken {
		return nil
	}

	first, cancel := context.WithTimeout(ctx, discoverTimeout)
	err := c.discover(first)
	cancel()
	if err == nil {
		return nil
	}
	//Some older servers never answer a method they do not know
	silent := errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil
	if !silent && !tryLegacy(err) {
		return err
	}
	return c.initialize(ctx)
}

// tryLegacy tells whether the answer to server/discover may come from a server
// of the older protocol.
func tryLegacy(err error) bool {
	var status *StatusError
	if errors.As(err, &status) {
		switch status.Status {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusTooManyRequests:
			return false
		}
	}
	var rpc *RPCError
	if errors.As(err, &rpc) {
		switch rpc.Code {
		case codeHeaderMismatch, codeMissingCapability:
			return false
		case codeUnsupportedVersion:
			for _, version := range rpc.supported() {
				if legacyVersions[version] {
					return true
				}
			}
			return false
		}
		return true
	}
	var format *FormatError
	return status != nil || errors.As(err, &format)
}

func (c *Client) discover(ctx context.Context) error {
	raw, err := c.exchange(ctx, connState{protocol: ModernVersion, modern: true}, "server/discover", map[string]interface{}{}, nil, nil)
	if err != nil {
		return err
	}
	var result struct {
		SupportedVersions []string                   `json:"supportedVersions"`
		Instructions      string                     `json:"instructions"`
		Meta              map[string]json.RawMessage `json:"_meta"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return &FormatError{Reason: "the answer to server/discover cannot be read"}
	}
	if len(result.SupportedVersions) > 0 && !contains(result.SupportedVersions, ModernVersion) {
		data, _ := json.Marshal(map[string]interface{}{"supported": result.SupportedVersions})
		return &RPCError{Code: codeUnsupportedVersion, Message: "The server speaks another version of the protocol", Data: data}
	}
	var info ServerInfo
	if rawInfo, ok := result.Meta[metaServerInfo]; ok {
		json.Unmarshal(rawInfo, &info)
	}
	c.connected(ModernVersion, true, "", info, result.Instructions)
	return nil
}

func (c *Client) initialize(ctx context.Context) error {
	var header http.Header
	raw, err := c.exchange(ctx, connState{}, "initialize", map[string]interface{}{
		"protocolVersion": LegacyVersion,
		"capabilities":    map[string]interface{}{},
		"clientInfo":      c.clientInfo(),
	}, nil, func(h http.Header) { header = h })
	if err != nil {
		return err
	}
	var result struct {
		ProtocolVersion string     `json:"protocolVersion"`
		ServerInfo      ServerInfo `json:"serverInfo"`
		Instructions    string     `json:"instructions"`
	}
	if err := json.Unmarshal(raw, &result); err != nil || result.ProtocolVersion == "" {
		return &FormatError{Reason: "the answer to initialize cannot be read"}
	}
	if !legacyVersions[result.ProtocolVersion] {
		data, _ := json.Marshal(map[string]interface{}{"supported": []string{result.ProtocolVersion}})
		return &RPCError{Code: codeUnsupportedVersion, Message: "The server speaks version " + clip(result.ProtocolVersion, 40) + " of the protocol, which is not supported", Data: data}
	}
	session := header.Get("Mcp-Session-Id")
	if len(session) > 1024 || !validHeaderValue(session) {
		return &FormatError{Reason: "the session id is not valid"}
	}
	s := connState{protocol: result.ProtocolVersion, session: session}
	if err := c.notify(ctx, s, "notifications/initialized", nil); err != nil {
		return err
	}
	c.connected(result.ProtocolVersion, false, session, result.ServerInfo, result.Instructions)
	return nil
}

func (c *Client) connected(protocol string, modern bool, session string, info ServerInfo, instructions string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.protocol = protocol
	c.modern = modern
	c.session = session
	c.generation++
	c.info = ServerInfo{Name: clip(info.Name, 200), Title: clip(info.Title, 200), Version: clip(info.Version, 80)}
	c.instructions = clip(strings.TrimSpace(instructions), maxInstructions)
}

func (c *Client) clientInfo() map[string]string {
	version := c.version
	if version == "" {
		version = "1.0"
	}
	return map[string]string{"name": clientName, "version": version}
}

// Close ends the session of an older server. The client can connect again.
func (c *Client) Close(ctx context.Context) {
	c.mu.Lock()
	s := connState{protocol: c.protocol, session: c.session}
	c.protocol = ""
	c.session = ""
	c.mu.Unlock()
	if s.session != "" {
		if req, err := http.NewRequestWithContext(ctx, http.MethodDelete, c.url, nil); err == nil {
			c.setHeaders(req, s)
			if resp, err := c.http.Do(req); err == nil {
				resp.Body.Close()
			}
		}
	}
	c.http.CloseIdleConnections()
}

// request sends a request on the connection, which it makes when there is
// none. A server that forgot the session (it restarted) or refuses the
// request before running it gets it a second time over a new connection.
func (c *Client) request(ctx context.Context, method string, params map[string]interface{}, onProgress ProgressFunc) (json.RawMessage, error) {
	if err := c.Connect(ctx); err != nil {
		return nil, err
	}
	s := c.state()
	raw, err := c.exchange(ctx, s, method, params, onProgress, nil)
	var status *StatusError
	if err == nil || !errors.As(err, &status) || (status.Status != http.StatusNotFound && status.Status != http.StatusBadRequest) {
		return raw, err
	}
	var rpc *RPCError
	if s.modern && errors.As(err, &rpc) && rpc.Code != codeUnsupportedVersion {
		//The request itself is wrong
		return nil, err
	}
	if cerr := c.connect(ctx, s.generation); cerr != nil {
		return nil, cerr
	}
	return c.exchange(ctx, c.state(), method, params, onProgress, nil)
}

// exchange sends one request and waits for its result.
func (c *Client) exchange(ctx context.Context, s connState, method string, params map[string]interface{}, onProgress ProgressFunc, onHeader func(http.Header)) (json.RawMessage, error) {
	sent := map[string]interface{}{}
	for key, value := range params {
		sent[key] = value
	}
	for round := 0; ; round++ {
		raw, err := c.exchangeOnce(ctx, s, method, sent, onProgress, onHeader)
		if err != nil || !s.modern {
			return raw, err
		}
		var kind struct {
			ResultType    string                     `json:"resultType"`
			InputRequests map[string]json.RawMessage `json:"inputRequests"`
			RequestState  json.RawMessage            `json:"requestState"`
		}
		if err := json.Unmarshal(raw, &kind); err != nil {
			return nil, &FormatError{Reason: "the result is not an object"}
		}
		if kind.ResultType != "input_required" {
			return raw, nil
		}
		if len(kind.InputRequests) > 0 || len(kind.RequestState) == 0 {
			return nil, &UnsupportedError{Reason: "The server asks for input that ArozOS cannot give"}
		}
		if round >= maxStateRounds {
			return nil, &UnsupportedError{Reason: "The server does not finish the request"}
		}
		sent["requestState"] = kind.RequestState
	}
}

func (c *Client) exchangeOnce(ctx context.Context, s connState, method string, params map[string]interface{}, onProgress ProgressFunc, onHeader func(http.Header)) (json.RawMessage, error) {
	id := c.nextID.Add(1)

	meta := map[string]interface{}{}
	if s.modern {
		meta[metaVersion] = s.protocol
		meta[metaClientInfo] = c.clientInfo()
		meta[metaCapabilities] = map[string]interface{}{}
	}
	if onProgress != nil {
		meta["progressToken"] = id
	}
	body := map[string]interface{}{}
	for key, value := range params {
		body[key] = value
	}
	if len(meta) > 0 {
		body["_meta"] = meta
	}
	payload, err := json.Marshal(map[string]interface{}{"jsonrpc": "2.0", "id": id, "method": method, "params": body})
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	c.setHeaders(req, s)
	if s.modern {
		req.Header.Set("Mcp-Method", method)
		if name, ok := params["name"].(string); ok && method == "tools/call" {
			req.Header.Set("Mcp-Name", encodeHeaderValue(name))
			args, _ := params["arguments"].(json.RawMessage)
			for key, value := range c.paramHeaders(name, args) {
				req.Header.Set(key, value)
			}
		}
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, cleanError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, statusError(resp, id)
	}
	if onHeader != nil {
		onHeader(resp.Header)
	}

	raw, err := c.readAnswer(ctx, s, resp, id, onProgress)
	if err != nil && !s.modern && s.protocol != "" && ctx.Err() != nil {
		//The older protocol wants to be told; the newer one sees the closed stream
		c.cancelled(s, id)
	}
	return raw, err
}

// cancelled tells an older server that nobody waits for a request any more.
func (c *Client) cancelled(s connState, id int64) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	go func() {
		defer cancel()
		c.notify(ctx, s, "notifications/cancelled", map[string]interface{}{"requestId": id, "reason": "The user stopped it"})
	}()
}

// setHeaders adds what every request carries. The headers of the user come
// first, so they can never replace those of the protocol.
func (c *Client) setHeaders(req *http.Request, s connState) {
	for key, value := range c.headers {
		req.Header.Set(key, value)
	}
	req.Header.Set("User-Agent", clientName)
	if req.Method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
	}
	if s.protocol != "" {
		req.Header.Set("MCP-Protocol-Version", s.protocol)
	}
	if s.session != "" {
		req.Header.Set("Mcp-Session-Id", s.session)
	}
}

// notify sends a message that gets no answer.
func (c *Client) notify(ctx context.Context, s connState, method string, params map[string]interface{}) error {
	message := map[string]interface{}{"jsonrpc": "2.0", "method": method}
	if params != nil {
		message["params"] = params
	}
	return c.send(ctx, s, message)
}

func (c *Client) send(ctx context.Context, s connState, message map[string]interface{}) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	c.setHeaders(req, s)
	resp, err := c.http.Do(req)
	if err != nil {
		return cleanError(ctx, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return statusError(resp, 0)
	}
	return nil
}

// message is one JSON-RPC message in either direction.
type message struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *RPCError       `json:"error"`
}

func (m *message) answers(id int64) bool {
	if m.Method != "" || len(m.ID) == 0 {
		return false
	}
	return strings.Trim(string(bytes.TrimSpace(m.ID)), `"`) == strconv.FormatInt(id, 10)
}

// parseMessages reads one message, or the list of them that version
// 2025-03-26 allows.
func parseMessages(data []byte) ([]message, error) {
	data = bytes.TrimSpace(data)
	if len(data) > 0 && data[0] == '[' {
		var list []message
		if err := json.Unmarshal(data, &list); err != nil {
			return nil, &FormatError{Reason: "the answer is not valid JSON"}
		}
		return list, nil
	}
	var single message
	if err := json.Unmarshal(data, &single); err != nil {
		return nil, &FormatError{Reason: "the answer is not valid JSON"}
	}
	return []message{single}, nil
}

// readAnswer reads the body of an answer, plain JSON or an event stream, until
// the result of the request comes.
func (c *Client) readAnswer(ctx context.Context, s connState, resp *http.Response, id int64, onProgress ProgressFunc) (json.RawMessage, error) {
	kind, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	body := &limitedReader{r: resp.Body, left: maxResponseSize}

	if kind != "text/event-stream" {
		data, err := io.ReadAll(body)
		if err != nil {
			return nil, cleanError(ctx, err)
		}
		messages, err := parseMessages(data)
		if err != nil {
			return nil, err
		}
		if raw, done, err := c.handle(ctx, s, messages, id, onProgress); done {
			return raw, err
		}
		return nil, &FormatError{Reason: "the answer belongs to no request"}
	}

	var lastEvent string
	retry := time.Second
	for resumes := 0; ; resumes++ {
		before := lastEvent
		raw, done, err := c.readStream(ctx, s, body, id, onProgress, &lastEvent, &retry)
		if done {
			return raw, err
		}
		var tooLarge *TooLargeError
		if errors.As(err, &tooLarge) {
			return nil, err
		}
		if lastEvent != before {
			resumes = 0
		}
		//The older protocol lets a server close the stream and go on later
		if ctx.Err() != nil || s.modern || lastEvent == "" || resumes >= maxStreamResumes {
			if err != nil {
				return nil, cleanError(ctx, err)
			}
			return nil, &FormatError{Reason: "the connection ended before the answer came"}
		}
		select {
		case <-ctx.Done():
			return nil, cleanError(ctx, ctx.Err())
		case <-time.After(retry):
		}
		next, err := c.resume(ctx, s, lastEvent)
		if err != nil {
			return nil, err
		}
		defer next.Close()
		body.r = next
	}
}

// resume opens the stream again after the last event that arrived.
func (c *Client) resume(ctx context.Context, s connState, lastEvent string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url, nil)
	if err != nil {
		return nil, err
	}
	c.setHeaders(req, s)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Last-Event-ID", lastEvent)
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, cleanError(ctx, err)
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		return nil, &FormatError{Reason: "the connection ended before the answer came"}
	}
	return resp.Body, nil
}

// readStream reads events until the result comes (done) or the stream ends.
func (c *Client) readStream(ctx context.Context, s connState, r io.Reader, id int64, onProgress ProgressFunc, lastEvent *string, retry *time.Duration) (json.RawMessage, bool, error) {
	events := newEventReader(r)
	for {
		event, err := events.next()
		if event.id != "" && validHeaderValue(event.id) {
			*lastEvent = event.id
		}
		if event.retry > 0 {
			*retry = min(event.retry, maxResumeDelay)
		}
		if len(bytes.TrimSpace(event.data)) > 0 && (event.name == "" || event.name == "message") {
			messages, perr := parseMessages(event.data)
			if perr != nil {
				return nil, true, perr
			}
			if raw, done, herr := c.handle(ctx, s, messages, id, onProgress); done {
				return raw, true, herr
			}
		}
		if err == io.EOF {
			return nil, false, nil
		}
		if err != nil {
			return nil, false, err
		}
	}
}

// handle looks at messages of the server. done is set when the answer to the
// request was among them.
func (c *Client) handle(ctx context.Context, s connState, messages []message, id int64, onProgress ProgressFunc) (json.RawMessage, bool, error) {
	for i := range messages {
		m := &messages[i]
		switch {
		case m.answers(id):
			if m.Error != nil {
				m.Error.Message = clip(m.Error.Message, 2000)
				return nil, true, m.Error
			}
			if len(m.Result) == 0 {
				return nil, true, &FormatError{Reason: "the answer holds no result"}
			}
			return m.Result, true, nil
		case m.Method == "notifications/progress" && onProgress != nil:
			var p struct {
				Token    json.RawMessage `json:"progressToken"`
				Progress float64         `json:"progress"`
				Total    float64         `json:"total"`
				Message  string          `json:"message"`
			}
			if json.Unmarshal(m.Params, &p) == nil && strings.Trim(string(p.Token), `"`) == strconv.FormatInt(id, 10) {
				onProgress(p.Progress, p.Total, clip(p.Message, 500))
			}
		case m.Method != "" && len(m.ID) > 0 && !s.modern:
			//An older server asks the client something. Only "ping" is known,
			//as the client offers no other capability.
			reply := map[string]interface{}{"jsonrpc": "2.0", "id": m.ID}
			if m.Method == "ping" {
				reply["result"] = map[string]interface{}{}
			} else {
				reply["error"] = map[string]interface{}{"code": codeMethodNotFound, "message": "Method not found"}
			}
			c.send(ctx, s, reply)
		}
	}
	return nil, false, nil
}

// statusError reads a refusal. A JSON-RPC error in the body is kept as well.
func statusError(resp *http.Response, id int64) error {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
	out := &StatusError{Status: resp.StatusCode}
	if messages, err := parseMessages(body); err == nil && len(messages) == 1 && messages[0].Error != nil {
		out.RPC = messages[0].Error
		out.RPC.Message = clip(out.RPC.Message, 2000)
	}
	return out
}

// cleanError takes the address out of a network error and prefers the reason
// the context ended.
func cleanError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var tooLarge *TooLargeError
	if errors.As(err, &tooLarge) {
		return tooLarge
	}
	var moved *MovedError
	if errors.As(err, &moved) {
		return moved
	}
	var wrapped *url.Error
	if errors.As(err, &wrapped) {
		err = wrapped.Err
	}
	return &NetworkError{Err: err}
}

// limitedReader fails, rather than ending, when more than the limit comes.
type limitedReader struct {
	r    io.Reader
	left int64
}

func (l *limitedReader) Read(p []byte) (int, error) {
	if l.left <= 0 {
		return 0, &TooLargeError{}
	}
	if int64(len(p)) > l.left {
		p = p[:l.left]
	}
	n, err := l.r.Read(p)
	l.left -= int64(n)
	return n, err
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

// clip cuts a text to a number of characters.
func clip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	count := 0
	for i := range text {
		if count == limit {
			return text[:i] + "…"
		}
		count++
	}
	return text
}

func validHeaderValue(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] > 0x7e {
			return false
		}
	}
	return true
}

// String names the server for people.
func (i ServerInfo) String() string {
	name := i.Title
	if name == "" {
		name = i.Name
	}
	return strings.TrimSpace(name + " " + i.Version)
}
