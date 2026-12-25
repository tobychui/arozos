package appstore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"imuslab.com/arozos/mod/netguard"
)

/*
	refresh.go

	Downloads a store. The new copy only replaces the old one after it was read
	successfully, so a store that is gone, moved or broken keeps showing its
	last good list, with the reason next to it.
*/

const (
	maxDownloadSize = 256 << 20
	refreshTimeout  = 20 * time.Minute
	stallTimeout    = 60 * time.Second //Without a single byte
)

// Reasons a refresh fails, translated by the page
const (
	codeHostNotFound = "hostnotfound" //The host name does not exist
	codeNetwork      = "network"      //No connection
	codeTimeout      = "timeout"
	codeStatus       = "status"  //The server answered with an error, detail is the status
	codePrivate      = "private" //A public store redirects into the local network
	codeNotZip       = "notzip"  //Something else is at the address
	codeVersion2     = "version2"
	codeNoApps       = "noapps"
	codeTooBig       = "toobig"
	codeInternal     = "internal" //A problem on this host, detail says which
)

// refreshError is a failure with its reason code
type refreshError struct {
	Code   string
	Detail string
}

func (e *refreshError) Error() string {
	if e.Detail == "" {
		return e.Code
	}
	return e.Code + ": " + e.Detail
}

// fail makes a refreshError from err
func fail(code string, err error) *refreshError {
	if err == nil {
		return &refreshError{Code: code}
	}
	return &refreshError{Code: code, Detail: clip(err.Error(), 300)}
}

// connectionError finds the reason a request failed
func connectionError(err error) *refreshError {
	var known *refreshError
	if errors.As(err, &known) {
		return known
	}
	var blocked *netguard.BlockedAddressError
	if errors.As(err, &blocked) {
		return &refreshError{Code: codePrivate, Detail: blocked.Host}
	}
	var dns *net.DNSError
	if errors.As(err, &dns) && dns.IsNotFound {
		return &refreshError{Code: codeHostNotFound, Detail: dns.Name}
	}
	var timeout net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout()) {
		return fail(codeTimeout, err)
	}
	return fail(codeNetwork, err)
}

// StartRefresh downloads a source in the background. It does nothing when that
// is already going on
func (m *Manager) StartRefresh(id string) error {
	state, err := m.beginRefresh(id)
	if err != nil || state == nil {
		return err
	}
	go m.runRefresh(id, state)
	return nil
}

// beginRefresh marks a source as being refreshed. The state is nil when it
// already is
func (m *Manager) beginRefresh(id string) (*refreshState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.find(id) == nil {
		return nil, errors.New("Store not found")
	}
	if m.refreshing[id] != nil {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), refreshTimeout)
	state := &refreshState{ctx: ctx, cancel: cancel}
	m.refreshing[id] = state
	return state, nil
}

// NightlyRefresh updates the lists of the enabled sources one after the other,
// if an administrator turned that on
func (m *Manager) NightlyRefresh() {
	if !m.Settings().AutoRefresh || !m.opts.Available() {
		return
	}
	for _, source := range m.Sources() {
		if !source.Enabled {
			continue
		}
		if state, err := m.beginRefresh(source.ID); err == nil && state != nil {
			m.runRefresh(source.ID, state)
		}
	}
}

// runRefresh downloads a source and records how that went
func (m *Manager) runRefresh(id string, state *refreshState) {
	defer state.cancel()
	m.mu.Lock()
	current := m.find(id)
	if current == nil || m.refreshing[id] != state {
		m.mu.Unlock()
		return
	}
	source := *current
	m.mu.Unlock()

	result, err := m.download(state, source)

	m.mu.Lock()
	current = m.find(id)
	if current == nil {
		//Removed while it was downloading
		m.mu.Unlock()
		m.dropCatalogue(id)
		m.files.Lock()
		os.Remove(m.zipPath(id))
		m.files.Unlock()
		return
	}
	if m.refreshing[id] != state {
		//Removed and added again: the outcome belongs to the newer download
		m.mu.Unlock()
		return
	}
	delete(m.refreshing, id)
	now := time.Now().Unix()
	current.CheckedAt = now
	current.ErrorCode, current.ErrorDetail = "", ""
	if err != nil {
		reason := connectionError(err)
		current.ErrorCode, current.ErrorDetail = reason.Code, reason.Detail
		m.opts.Log("Unable to update app store "+current.URL, err)
	} else if result != nil {
		current.UpdatedAt = now
		current.ETag, current.LastModified = result.etag, result.lastModified
		current.Apps = len(result.catalogue.Apps)
		current.Skipped = result.catalogue.SkippedCount
		current.Maintainer = result.catalogue.Maintainer
		if len(result.catalogue.Name) > 0 {
			current.Name = result.catalogue.Name
		}
	}
	if err := m.saveSources(); err != nil {
		m.opts.Log("Unable to save the app store list", err)
	}
	m.mu.Unlock()

	if err == nil && result != nil {
		m.pruneImages()
	}
}

// downloaded is a new copy of a store that is already in place
type downloaded struct {
	catalogue    *Catalogue
	etag         string
	lastModified string
}

// download fetches a store, reads it and puts it in place. The result is nil
// when the copy on disk is still current
func (m *Manager) download(state *refreshState, source Source) (*downloaded, error) {
	u, err := url.Parse(source.URL)
	if err != nil {
		return nil, fail(codeInternal, err)
	}
	if err := os.MkdirAll(m.opts.DataDir, 0755); err != nil {
		return nil, fail(codeInternal, err)
	}
	ctx, cancel := context.WithCancelCause(state.ctx)
	defer cancel(nil)

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, source.URL, nil)
	if err != nil {
		return nil, fail(codeInternal, err)
	}
	request.Header.Set("User-Agent", "ArozOS")
	if m.catalogue(source.ID) != nil {
		//Only with a copy that can be read, or a damaged one would stay forever
		if source.ETag != "" {
			request.Header.Set("If-None-Match", source.ETag)
		} else if source.LastModified != "" {
			request.Header.Set("If-Modified-Since", source.LastModified)
		}
	}
	transport := m.transportFor(ctx, u.Hostname())
	if closer, ok := transport.(interface{ CloseIdleConnections() }); ok {
		defer closer.CloseIdleConnections()
	}
	response, err := (&http.Client{Transport: transport}).Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	switch {
	case response.StatusCode == http.StatusNotModified:
		return nil, nil
	case response.StatusCode != http.StatusOK:
		return nil, &refreshError{Code: codeStatus, Detail: strconv.Itoa(response.StatusCode)}
	case response.ContentLength > maxDownloadSize:
		return nil, fail(codeTooBig, nil)
	}

	temporary, err := os.CreateTemp(m.opts.DataDir, source.ID+"-*.download")
	if err != nil {
		return nil, fail(codeInternal, err)
	}
	defer os.Remove(temporary.Name())
	stalled := time.AfterFunc(stallTimeout, func() { cancel(&refreshError{Code: codeTimeout}) })
	defer stalled.Stop()
	received, err := io.Copy(temporary, &progressReader{
		reader: io.LimitReader(response.Body, maxDownloadSize+1),
		onRead: func(n int) {
			state.received.Add(int64(n))
			stalled.Reset(stallTimeout)
		},
	})
	if closeErr := temporary.Close(); err == nil && closeErr != nil {
		return nil, fail(codeInternal, closeErr)
	}
	if err != nil {
		if cause := context.Cause(ctx); cause != nil {
			return nil, cause
		}
		var pathError *os.PathError
		if errors.As(err, &pathError) {
			return nil, fail(codeInternal, err) //The disk is full, most likely
		}
		return nil, err
	}
	if received > maxDownloadSize {
		return nil, fail(codeTooBig, nil)
	}

	catalogue, err := ReadCatalogue(temporary.Name())
	switch {
	case errors.Is(err, errNotZip):
		if isVersion2Store(temporary.Name()) {
			return nil, fail(codeVersion2, nil)
		}
		return nil, fail(codeNotZip, nil)
	case errors.Is(err, errNoApps):
		return nil, fail(codeNoApps, nil)
	case errors.Is(err, errTooBig):
		return nil, fail(codeTooBig, nil)
	case err != nil:
		return nil, fail(codeInternal, err)
	}

	//Both locks, in the order catalogue() takes them, so that nobody sees the
	//new file with the old list
	m.catalogueMu.Lock()
	defer m.catalogueMu.Unlock()
	m.files.Lock()
	defer m.files.Unlock()
	if err := os.Rename(temporary.Name(), m.zipPath(source.ID)); err != nil {
		return nil, fail(codeInternal, err)
	}
	m.catalogues[source.ID] = catalogue
	return &downloaded{
		catalogue:    catalogue,
		etag:         response.Header.Get("ETag"),
		lastModified: response.Header.Get("Last-Modified"),
	}, nil
}

// isVersion2Store recognises the store.json or index.json of the newer kind of
// store, which has one file per app instead of a zip
func isVersion2Store(file string) bool {
	content, err := readHead(file, 4<<20)
	if err != nil || !bytes.HasPrefix(bytes.TrimSpace(content), []byte("{")) {
		return false
	}
	document := map[string]json.RawMessage{}
	if json.Unmarshal(content, &document) != nil {
		return false
	}
	for _, key := range []string{"store_id", "apps", "index_url"} {
		if _, ok := document[key]; ok {
			return true
		}
	}
	return false
}

// readHead reads at most limit bytes of a file
func readHead(file string, limit int64) ([]byte, error) {
	f, err := os.Open(filepath.Clean(file))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}

// progressReader reports how much was read
type progressReader struct {
	reader io.Reader
	onRead func(n int)
}

func (p *progressReader) Read(buffer []byte) (int, error) {
	n, err := p.reader.Read(buffer)
	if n > 0 {
		p.onRead(n)
	}
	return n, err
}
