package peer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/cluster/acn"
)

// Peer is a server a vault keeps backups for.
type Peer struct {
	ID      string    `json:"id"`
	Name    string    `json:"name"`
	Host    string    `json:"host,omitempty"`
	Key     string    `json:"key"`   // its public key
	Quota   int64     `json:"quota"` // bytes; 0 is no limit
	Created time.Time `json:"created"`
	Seen    time.Time `json:"seen,omitempty"` // its last request
}

// Registry is the vault's state, kept by its host.
type Registry interface {
	// VaultID is the vault's id, "" while it is off.
	VaultID() string
	// Root is the folder holding a folder per peer; an error when it
	// cannot be reached now, such as a disk that is not mounted.
	Root() (string, error)
	// Peer looks a paired peer up.
	Peer(id string) (Peer, bool)
	// Redeem checks an invite's secret, uses it up and saves the peer it
	// pairs, which gets its id and quota from the invite.
	Redeem(secret string, p Peer) (Peer, error)
	// Seen notes a peer's request.
	Seen(id string, t time.Time)
}

// Server serves the vault side of the protocol.
type Server struct {
	reg      Registry
	verifier *acn.Verifier
	now      func() time.Time

	mu      sync.Mutex
	used    map[string]int64 // bytes per peer, counted at its first request
	uploads map[string]*upload
	seen    map[string]time.Time
	swept   map[string]bool // vault folders cleaned of old uploads
}

type upload struct {
	mu         sync.Mutex // pieces of one upload are written one at a time
	peer, name string
	file       string
	size, done int64
	started    time.Time
}

// NewServer makes a vault server. now is the clock (nil: time.Now); the
// times in signatures are always checked against the real clock, which
// the other server's clock must be within acn.MaxClockSkew of.
func NewServer(reg Registry, now func() time.Time) *Server {
	if now == nil {
		now = time.Now
	}
	s := &Server{reg: reg, now: now, used: map[string]int64{}, uploads: map[string]*upload{}, seen: map[string]time.Time{}, swept: map[string]bool{}}
	s.verifier = acn.NewVerifier(reg.VaultID, resolver{reg})
	return s
}

type resolver struct{ reg Registry }

func (r resolver) ResolvePeer(id string) (*acn.Peer, bool) {
	p, ok := r.reg.Peer(id)
	if !ok {
		return nil, false
	}
	key, err := acn.DecodePublicKey(p.Key)
	if err != nil {
		return nil, false
	}
	return &acn.Peer{ID: p.ID, Name: p.Name, PublicKey: key}, true
}

func fail(w http.ResponseWriter, status int, code string, err error) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(wireError{Error: err.Error(), Code: code})
}

func reply(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

// failErr answers with the status and code of a backend error.
func failErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, backend.ErrNotExist):
		fail(w, http.StatusNotFound, codeNotExist, errors.New("no such object"))
	case errors.Is(err, backend.ErrInvalidName):
		fail(w, http.StatusBadRequest, codeInvalid, err)
	case errors.Is(err, backend.ErrRange):
		fail(w, http.StatusRequestedRangeNotSatisfiable, codeRange, err)
	case errors.Is(err, backend.ErrIsDir):
		fail(w, http.StatusConflict, codeIsDir, err)
	case errors.Is(err, ErrQuota):
		fail(w, http.StatusInsufficientStorage, codeQuota, err)
	default:
		fail(w, http.StatusInternalServerError, "", errors.New("the vault could not do this"))
	}
}

// ServeHTTP answers the requests under BasePath.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	op, ok := strings.CutPrefix(r.URL.Path, BasePath+"/")
	if !ok || s.reg.VaultID() == "" {
		fail(w, http.StatusNotFound, codeOff, ErrVaultOff)
		return
	}
	if op == "pair" {
		s.pair(w, r)
		return
	}
	if r.ContentLength > ChunkSize+1024 {
		fail(w, http.StatusRequestEntityTooLarge, codeBad, errors.New("request too large"))
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, ChunkSize+1024)
	id, body, err := s.verifier.VerifyRequest(r)
	if err != nil {
		code := codeBad
		if errors.Is(err, acn.ErrUnknownNode) {
			code = codeNotPaired
		}
		fail(w, http.StatusForbidden, code, err)
		return
	}
	peerID := id.NodeID
	s.noteSeen(peerID)
	root, err := s.reg.Root()
	if err != nil {
		fail(w, http.StatusServiceUnavailable, codeUnavailable, ErrUnavailable)
		return
	}
	tree, err := s.tree(root, peerID)
	if err != nil {
		failErr(w, err)
		return
	}
	defer tree.Close()
	q := r.URL.Query()
	ctx := r.Context()
	switch op {
	case "space":
		p, _ := s.reg.Peer(peerID)
		used, err := s.usage(ctx, peerID, tree)
		if err != nil {
			failErr(w, err)
			return
		}
		reply(w, Space{Used: used, Quota: p.Quota})
	case "stat":
		info, err := tree.Stat(ctx, q.Get("name"))
		if err == nil && info.IsDir {
			err = backend.ErrNotExist
		}
		if err != nil {
			failErr(w, err)
			return
		}
		reply(w, wireInfo{Name: info.Name, Size: info.Size, ModTime: info.ModTime})
	case "list":
		s.list(ctx, w, tree, q.Get("prefix"), q.Get("after"))
	case "get":
		s.get(ctx, w, tree, q)
	case "put":
		if r.Method != http.MethodPost {
			fail(w, http.StatusMethodNotAllowed, codeBad, errors.New("use POST"))
			return
		}
		s.put(ctx, w, root, peerID, tree, q, body)
	case "delete":
		if r.Method != http.MethodPost {
			fail(w, http.StatusMethodNotAllowed, codeBad, errors.New("use POST"))
			return
		}
		name := q.Get("name")
		size := s.sizeOf(ctx, tree, name)
		if err := tree.Delete(ctx, name); err != nil {
			failErr(w, err)
			return
		}
		s.addUsed(peerID, -size)
		reply(w, struct{}{})
	default:
		fail(w, http.StatusNotFound, codeBad, errors.New("unknown request"))
	}
}

// tree opens a peer's folder.
func (s *Server) tree(root, peerID string) (*local.Tree, error) {
	if !validID(peerID) {
		return nil, backend.ErrInvalidName
	}
	dir := filepath.Join(root, peerID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	return local.Open(dir)
}

func validID(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for _, c := range id {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func (s *Server) noteSeen(id string) {
	now := s.now()
	s.mu.Lock()
	last := s.seen[id]
	if now.Sub(last) >= time.Minute {
		s.seen[id] = now
	}
	s.mu.Unlock()
	if now.Sub(last) >= time.Minute {
		s.reg.Seen(id, now)
	}
}

func (s *Server) pair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		fail(w, http.StatusMethodNotAllowed, codeBad, errors.New("use POST"))
		return
	}
	var req pairRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&req); err != nil {
		fail(w, http.StatusBadRequest, codeBad, errors.New("not a pairing request"))
		return
	}
	if _, err := acn.DecodePublicKey(req.Key); err != nil {
		fail(w, http.StatusBadRequest, codeBad, errors.New("not a public key"))
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" || len(name) > 120 || len(req.Host) > 255 {
		fail(w, http.StatusBadRequest, codeBad, errors.New("give the server a name"))
		return
	}
	p, err := s.reg.Redeem(req.Secret, Peer{Name: name, Host: req.Host, Key: req.Key})
	if err != nil {
		fail(w, http.StatusForbidden, codeExpired, ErrExpired)
		return
	}
	reply(w, PairResult{Peer: p.ID, Vault: s.reg.VaultID(), Quota: p.Quota})
}

// usage counts a peer's bytes once, then keeps the count up to date.
func (s *Server) usage(ctx context.Context, peerID string, tree backend.Store) (int64, error) {
	s.mu.Lock()
	n, ok := s.used[peerID]
	s.mu.Unlock()
	if ok {
		return n, nil
	}
	var total int64
	err := tree.List(ctx, "", func(i backend.Info) error {
		total += i.Size
		return nil
	})
	if err != nil {
		return 0, err
	}
	s.mu.Lock()
	if n, ok = s.used[peerID]; !ok {
		s.used[peerID], n = total, total
	}
	s.mu.Unlock()
	return n, nil
}

func (s *Server) addUsed(peerID string, delta int64) {
	s.mu.Lock()
	if _, ok := s.used[peerID]; ok {
		s.used[peerID] += delta
		if s.used[peerID] < 0 {
			s.used[peerID] = 0
		}
	}
	s.mu.Unlock()
}

// Used is a peer's bytes, as far as they were counted; -1 when not yet.
func (s *Server) Used(peerID string) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.used[peerID]; ok {
		return n
	}
	return -1
}

// Forget drops what the server remembers of a peer, after it was revoked.
func (s *Server) Forget(peerID string) {
	s.mu.Lock()
	delete(s.used, peerID)
	delete(s.seen, peerID)
	for k, u := range s.uploads {
		if u.peer == peerID {
			os.Remove(u.file)
			delete(s.uploads, k)
		}
	}
	s.mu.Unlock()
}

func (s *Server) sizeOf(ctx context.Context, tree backend.Store, name string) int64 {
	if info, err := tree.Stat(ctx, name); err == nil && !info.IsDir {
		return info.Size
	}
	return 0
}

func (s *Server) list(ctx context.Context, w http.ResponseWriter, tree backend.Store, prefix, after string) {
	const pageSize = 1000
	var items []wireInfo
	err := tree.List(ctx, prefix, func(i backend.Info) error {
		if i.Name > after {
			items = append(items, wireInfo{Name: i.Name, Size: i.Size, ModTime: i.ModTime})
		}
		return nil
	})
	if err != nil && !errors.Is(err, backend.ErrNotExist) {
		failErr(w, err)
		return
	}
	sortInfos(items)
	page := listPage{Items: items}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		page.Next = items[pageSize-1].Name
	}
	if page.Items == nil {
		page.Items = []wireInfo{}
	}
	reply(w, page)
}

func (s *Server) get(ctx context.Context, w http.ResponseWriter, tree backend.Store, q map[string][]string) {
	get := func(k string) string {
		if v := q[k]; len(v) > 0 {
			return v[0]
		}
		return ""
	}
	off, err1 := strconv.ParseInt(get("off"), 10, 64)
	n, err2 := strconv.ParseInt(get("len"), 10, 64)
	if err1 != nil || err2 != nil || off < 0 || n < 1 || n > ChunkSize {
		fail(w, http.StatusBadRequest, codeBad, errors.New("bad range"))
		return
	}
	name := get("name")
	info, err := tree.Stat(ctx, name)
	if err == nil && info.IsDir {
		err = backend.ErrIsDir
	}
	if err != nil {
		failErr(w, err)
		return
	}
	if off > info.Size {
		failErr(w, backend.ErrRange)
		return
	}
	if off+n > info.Size {
		n = info.Size - off
	}
	var buf []byte
	if n > 0 {
		rc, err := tree.Get(ctx, name, off, n)
		if err != nil {
			failErr(w, err)
			return
		}
		buf, err = io.ReadAll(rc)
		rc.Close()
		if err != nil {
			failErr(w, err)
			return
		}
	}
	sum := sha256.Sum256(buf)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set(headerSum, hex.EncodeToString(sum[:]))
	w.Header().Set("X-Aroz-Size", strconv.FormatInt(info.Size, 10))
	w.Write(buf)
}

// put takes one piece of an object. The first piece of an upload starts it,
// pieces come in order, and the last one (off + its length = size) checks
// the whole object's SHA-256 and stores it.
func (s *Server) put(ctx context.Context, w http.ResponseWriter, root, peerID string, tree backend.Store, q map[string][]string, body []byte) {
	get := func(k string) string {
		if v := q[k]; len(v) > 0 {
			return v[0]
		}
		return ""
	}
	name, id, sum := get("name"), get("upload"), get("sum")
	off, err1 := strconv.ParseInt(get("off"), 10, 64)
	size, err2 := strconv.ParseInt(get("size"), 10, 64)
	final := err1 == nil && err2 == nil && off+int64(len(body)) == size
	if err1 != nil || err2 != nil || off < 0 || size < 0 || off+int64(len(body)) > size || (final && len(sum) != 64) || !validID(id) || len(body) > ChunkSize {
		fail(w, http.StatusBadRequest, codeBad, errors.New("bad upload"))
		return
	}
	if _, err := tree.Stat(ctx, name); err != nil && !errors.Is(err, backend.ErrNotExist) {
		failErr(w, err)
		return
	}
	if off == 0 {
		p, _ := s.reg.Peer(peerID)
		used, err := s.usage(ctx, peerID, tree)
		if err != nil {
			failErr(w, err)
			return
		}
		if p.Quota > 0 && used-s.sizeOf(ctx, tree, name)+size > p.Quota {
			failErr(w, ErrQuota)
			return
		}
	}
	if off == 0 && final {
		// The whole object in one piece, as most are.
		got := sha256.Sum256(body)
		if hex.EncodeToString(got[:]) != sum {
			fail(w, http.StatusBadRequest, codeBad, errors.New("the object arrived damaged"))
			return
		}
		s.store(ctx, w, peerID, tree, name, bytes.NewReader(body), size)
		return
	}
	key := peerID + "/" + id
	s.mu.Lock()
	u := s.uploads[key]
	if off == 0 {
		if u != nil {
			os.Remove(u.file)
		}
		s.cleanUploadsLocked(root)
		u = &upload{peer: peerID, name: name, size: size, started: s.now(),
			file: filepath.Join(root, UploadsFolder, peerID+"-"+id)}
		s.uploads[key] = u
	}
	s.mu.Unlock()
	if u == nil {
		fail(w, http.StatusConflict, codeBad, errors.New("the upload is out of step; start it again"))
		return
	}
	u.mu.Lock()
	if u.name != name || u.size != size || u.done != off {
		u.mu.Unlock()
		fail(w, http.StatusConflict, codeBad, errors.New("the upload is out of step; start it again"))
		return
	}
	if err := appendFile(u.file, off == 0, body); err != nil {
		u.mu.Unlock()
		failErr(w, err)
		return
	}
	u.done += int64(len(body))
	u.mu.Unlock()
	if !final {
		reply(w, struct{}{})
		return
	}
	s.mu.Lock()
	delete(s.uploads, key)
	s.mu.Unlock()
	defer os.Remove(u.file)
	f, err := os.Open(u.file)
	if err != nil {
		failErr(w, err)
		return
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		failErr(w, err)
		return
	}
	if hex.EncodeToString(h.Sum(nil)) != sum {
		fail(w, http.StatusBadRequest, codeBad, errors.New("the object arrived damaged"))
		return
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		failErr(w, err)
		return
	}
	s.store(ctx, w, peerID, tree, name, f, size)
}

func (s *Server) store(ctx context.Context, w http.ResponseWriter, peerID string, tree backend.Store, name string, r io.Reader, size int64) {
	old := s.sizeOf(ctx, tree, name)
	if err := tree.Put(ctx, name, r, size); err != nil {
		failErr(w, err)
		return
	}
	s.addUsed(peerID, size-old)
	reply(w, struct{}{})
}

func appendFile(name string, first bool, b []byte) error {
	if first {
		if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
			return err
		}
	}
	flag := os.O_WRONLY | os.O_CREATE | os.O_APPEND
	if first {
		flag = os.O_WRONLY | os.O_CREATE | os.O_TRUNC
	}
	f, err := os.OpenFile(name, flag, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

// cleanUploadsLocked forgets uploads that stopped a day ago, and before the
// first one after a start removes what the last start left: no upload goes
// on over a restart.
func (s *Server) cleanUploadsLocked(root string) {
	if !s.swept[root] {
		s.swept[root] = true
		dir := filepath.Join(root, UploadsFolder)
		left, _ := os.ReadDir(dir)
		for _, f := range left {
			if f.Type().IsRegular() {
				os.Remove(filepath.Join(dir, f.Name()))
			}
		}
	}
	now := s.now()
	for k, u := range s.uploads {
		if now.Sub(u.started) > 24*time.Hour {
			os.Remove(u.file)
			delete(s.uploads, k)
		}
	}
}

func sortInfos(items []wireInfo) {
	sort.Slice(items, func(a, b int) bool { return items[a].Name < items[b].Name })
}
