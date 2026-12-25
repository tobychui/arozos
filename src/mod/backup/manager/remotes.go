package manager

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/connect"
	"imuslab.com/arozos/mod/backup/backend/remote"
	"imuslab.com/arozos/mod/backup/manager/peer"
	"imuslab.com/arozos/mod/netguard"
)

// A remote is a server a user saved as a place for backups: an SFTP, SMB,
// FTP or WebDAV share, or an S3 bucket. A job backs up into one with the
// target "remote:/<id>/<folder>". Its password is sealed like passphrases
// and never leaves the server.
//
// An administrator may share a remote with every user, optionally with a
// quota for each. The jobs of other users then write below
// users/<name>/ in it, so they never see each other's backups; the owner's
// own jobs write from its root, so sharing and unsharing never moves a
// backup.

// Tables of remotes.
const (
	tableRemotes = "remotes"
	tableUsage   = "remoteusage" // bytes each user keeps on a shared remote
)

// RemotePrefix starts the target of a job that backs up to a remote.
const RemotePrefix = "remote:/"

// DialFunc opens a network connection for a user's remote.
type DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error)

// Remote is a saved server.
type Remote struct {
	ID     string        `json:"id"`
	Owner  string        `json:"owner"`
	Name   string        `json:"name"`
	Config remote.Config `json:"config"`
	// Vault is set for a vault on another ArozOS server (vault.go), which
	// has no Config.
	Vault *peer.Link `json:"vault,omitempty"`
	// Shared lets every user back up here (administrators only).
	Shared bool `json:"shared,omitempty"`
	// Quota caps the bytes each other user keeps on a shared remote; 0 is
	// none.
	Quota int64 `json:"quota,omitempty"`
	// Limit caps the bytes per second every run writes here; 0 is none.
	Limit int64 `json:"limit,omitempty"`
	// KeepsTimes is whether mirror and sync backups can use it, learnt
	// when it was saved.
	KeepsTimes bool      `json:"keepsTimes"`
	Created    time.Time `json:"created"`
	Updated    time.Time `json:"updated"`
}

// RemoteView is a remote as one user sees it. Other users of a shared
// remote see its name and limits, not where it is or how it signs in.
type RemoteView struct {
	Remote
	Kind      string `json:"kind"`
	URL       string `json:"url,omitempty"`
	Mine      bool   `json:"mine"`
	HasSecret bool   `json:"hasSecret"`
	Jobs      int    `json:"jobs"` // the viewer's jobs that use it
	Used      int64  `json:"used"` // the viewer's bytes on a shared remote
}

// RemoteTest is what testing a server found.
type RemoteTest struct {
	OK bool `json:"ok"`
	// Error says why it failed. It is not named "error" in JSON: the web
	// app takes any answer with that field for a refused request.
	Error string `json:"problem,omitempty"`
	// HostKey is set when an SFTP server's key needs confirming: unknown,
	// or (Changed) different from the saved one.
	HostKey *KeyToConfirm `json:"hostKey,omitempty"`
	// Certificate is set when a TLS certificate is not trusted by the
	// system and needs confirming.
	Certificate *KeyToConfirm `json:"certificate,omitempty"`
	KeepsTimes  bool          `json:"keepsTimes"`
	// Confirm is set when the saved secret would go to another address:
	// nothing was connected to, and the user has to confirm it first.
	Confirm bool `json:"confirm,omitempty"`
}

// KeyToConfirm is a host key or certificate shown to the user.
type KeyToConfirm struct {
	Algorithm   string `json:"algorithm,omitempty"`
	Fingerprint string `json:"fingerprint"`
	Subject     string `json:"subject,omitempty"`
	Changed     bool   `json:"changed,omitempty"`
}

// ErrNoRemote: the remote of a job is gone or not shared with its owner.
var ErrNoRemote = errors.New("the server of this backup was removed, or is no longer shared with you")

// ErrRemoteQuota: a write would take the user over their quota on a
// shared remote.
var ErrRemoteQuota = errors.New("your space on the backup server is used up; ask the administrator for more, or remove old backups")

func remoteSecretKey(id string) string { return "remote/" + id }

// IsRemoteTarget reports whether a job's target is a remote.
func IsRemoteTarget(target string) bool {
	return strings.HasPrefix(target, RemotePrefix)
}

// splitRemoteTarget reads "remote:/<id>/<folder>".
func splitRemoteTarget(target string) (id, folder string, ok bool) {
	rest, ok := strings.CutPrefix(cleanVPath(target), RemotePrefix)
	if !ok {
		return "", "", false
	}
	id, folder, _ = strings.Cut(rest, "/")
	return id, folder, id != ""
}

// checkRemoteFolder refuses folders that would climb out of a user's area.
func checkRemoteFolder(folder string) error {
	for _, e := range strings.Split(folder, "/") {
		if e == ".." || strings.ContainsAny(e, "\\\x00") {
			return fmt.Errorf("%q is not a folder name", e)
		}
	}
	return nil
}

// validUserFolder: user names become folder names on shared remotes.
func validUserFolder(user string) bool {
	return user != "" && user != "." && user != ".." && !strings.ContainsAny(user, "/\\:\x00")
}

// loadRemotes reads the saved remotes and usage counters.
func (m *Manager) loadRemotes() error {
	rows, err := m.st.db.ListTable(tableRemotes)
	if err != nil {
		return err
	}
	for _, kv := range rows {
		var r Remote
		if json.Unmarshal(kv[1], &r) == nil && r.ID != "" {
			m.remotes[r.ID] = r
		}
	}
	rows, err = m.st.db.ListTable(tableUsage)
	if err != nil {
		return err
	}
	for _, kv := range rows {
		var n int64
		if json.Unmarshal(kv[1], &n) == nil {
			m.usage[string(kv[0])] = n
		}
	}
	return nil
}

func (m *Manager) dialFor(user string) DialFunc {
	if m.opts.Dial == nil {
		return nil
	}
	return m.opts.Dial(user)
}

// Remotes lists the remotes user may use: their own and shared ones.
func (m *Manager) Remotes(user string) []RemoteView {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []RemoteView{}
	for _, r := range m.remotes {
		if r.Owner == user || r.Shared {
			out = append(out, m.remoteViewLocked(r, user))
		}
	}
	sort.Slice(out, func(a, b int) bool {
		if out[a].Name != out[b].Name {
			return out[a].Name < out[b].Name
		}
		return out[a].ID < out[b].ID
	})
	return out
}

// AllRemotes lists every remote, for administrators.
func (m *Manager) AllRemotes() []RemoteView {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []RemoteView{}
	for _, r := range m.remotes {
		v := m.remoteViewLocked(r, r.Owner)
		out = append(out, v)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Name < out[b].Name })
	return out
}

// Remote returns one remote as user sees it.
func (m *Manager) Remote(id, user string) (RemoteView, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.remotes[id]
	if !ok || (r.Owner != user && !r.Shared) {
		return RemoteView{}, false
	}
	return m.remoteViewLocked(r, user), true
}

// RemoteOwner returns who owns a remote.
func (m *Manager) RemoteOwner(id string) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.remotes[id]
	return r.Owner, ok
}

func (m *Manager) remoteViewLocked(r Remote, user string) RemoteView {
	v := RemoteView{Remote: r, Kind: string(r.Config.Kind()), Mine: r.Owner == user}
	if r.Vault != nil {
		v.Kind = KindVault
	}
	for _, j := range m.jobs {
		if j.Owner != user {
			continue
		}
		if id, _, ok := splitRemoteTarget(j.Target); ok && id == r.ID {
			v.Jobs++
		}
	}
	switch {
	case v.Mine && r.Vault != nil:
		v.URL = r.Vault.URL
	case v.Mine:
		v.URL = r.Config.URL()
		v.HasSecret = m.st.db.KeyExists(tableSecrets, remoteSecretKey(r.ID))
	default:
		v.Config = remote.Config{Scheme: r.Config.Scheme}
		v.Vault = nil
		v.Used = m.usage[r.ID+"/"+user]
	}
	return v
}

// validate checks a remote's own fields.
func (r *Remote) validate() error {
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" {
		return errors.New("give the server a name")
	}
	if utf8.RuneCountInString(r.Name) > maxNameLength {
		return fmt.Errorf("the name is longer than %d characters", maxNameLength)
	}
	if r.Vault != nil {
		r.Config = remote.Config{}
	} else if err := r.Config.Validate(); err != nil {
		return err
	}
	if r.Quota < 0 || r.Limit < 0 {
		return errors.New("the quota and the speed limit must not be negative")
	}
	if !r.Shared {
		r.Quota = 0
	}
	return nil
}

// TestRemote connects to a server as owner and reports what it found.
// With id set and sec empty, the saved secret of that remote is used, so a
// form can test an edited remote without asking for the password again. A
// changed address needs ConfirmMove first.
func (m *Manager) TestRemote(ctx context.Context, owner, id string, cfg remote.Config, sec remote.Secret) RemoteTest {
	if err := cfg.Validate(); err != nil {
		return RemoteTest{Error: err.Error()}
	}
	if id != "" && sec.Empty() {
		m.mu.Lock()
		r, ok := m.remotes[id]
		m.mu.Unlock()
		if ok && r.Owner == owner {
			if m.needsConfirm(owner, r, cfg) {
				return RemoteTest{Confirm: true}
			}
			sec, _ = m.remoteSecret(id)
		}
	}
	s, err := connect.Open(ctx, cfg, sec, remote.Options{Dial: m.dialFor(owner), Timeout: 20 * time.Second})
	if err != nil {
		return testFailure(err)
	}
	defer s.Close()
	if err := connect.Prepare(ctx, s, false); err != nil && !errors.Is(err, backend.ErrNotExist) {
		return testFailure(err)
	}
	return RemoteTest{OK: true, KeepsTimes: connect.KeepsTimes(s)}
}

func testFailure(err error) RemoteTest {
	var hk *remote.HostKeyError
	var ce *remote.CertificateError
	switch {
	case errors.As(err, &hk):
		return RemoteTest{Error: err.Error(), HostKey: &KeyToConfirm{Algorithm: hk.Algorithm, Fingerprint: hk.Fingerprint, Changed: hk.Expected != ""}}
	case errors.As(err, &ce):
		return RemoteTest{Error: err.Error(), Certificate: &KeyToConfirm{Fingerprint: ce.Fingerprint, Subject: ce.Subject, Changed: ce.Pinned != ""}}
	case errors.Is(err, remote.ErrAuth):
		return RemoteTest{Error: "the server refused the user name or password"}
	}
	return RemoteTest{Error: explainRemote(err).Error()}
}

// AddRemote saves a server for r.Owner after connecting to it. Whether the
// owner may share it is the caller's business.
func (m *Manager) AddRemote(ctx context.Context, r Remote, sec remote.Secret) (RemoteView, error) {
	if r.Owner == "" {
		return RemoteView{}, errors.New("a server needs an owner")
	}
	if err := r.validate(); err != nil {
		return RemoteView{}, err
	}
	keeps, err := m.checkRemote(ctx, r, sec)
	if err != nil {
		return RemoteView{}, err
	}
	r.KeepsTimes = keeps
	r.ID = newID()
	r.Created = m.now()
	r.Updated = r.Created
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return RemoteView{}, ErrClosed
	}
	if err := m.putRemoteSecret(r.ID, sec); err != nil {
		return RemoteView{}, err
	}
	if err := m.st.db.Write(tableRemotes, r.ID, r); err != nil {
		m.st.db.Delete(tableSecrets, remoteSecretKey(r.ID))
		return RemoteView{}, err
	}
	m.remotes[r.ID] = r
	m.log.Info("backup server added", "remote", r.ID, "owner", r.Owner, "kind", string(r.Config.Kind()))
	return m.remoteViewLocked(r, r.Owner), nil
}

// UpdateRemote changes a remote for the user by; sec nil keeps the saved
// secret, which needs ConfirmMove first when the address changes. A changed
// address or secret is tested first. Jobs on it are not moved.
func (m *Manager) UpdateRemote(ctx context.Context, by string, r Remote, sec *remote.Secret) (RemoteView, error) {
	m.mu.Lock()
	old, ok := m.remotes[r.ID]
	m.mu.Unlock()
	if !ok {
		return RemoteView{}, ErrNoRemote
	}
	r.Owner, r.Created, r.KeepsTimes = old.Owner, old.Created, old.KeepsTimes
	if old.Vault != nil {
		// A vault keeps its pairing; only a newly trusted certificate
		// may change, after a test.
		link := *old.Vault
		if r.Vault != nil {
			link.CertPin = r.Vault.CertPin
		}
		r.Vault, sec = &link, nil
	} else {
		r.Vault = nil
	}
	if err := r.validate(); err != nil {
		return RemoteView{}, err
	}
	if r.Vault != nil && r.Vault.CertPin != old.Vault.CertPin {
		if t := m.checkVault(ctx, r); !t.OK {
			return RemoteView{}, errors.New(t.Error)
		}
	}
	if r.Vault == nil && (r.Config != old.Config || sec != nil) {
		use := remote.Secret{}
		if sec != nil {
			use = *sec
		} else {
			if m.needsConfirm(by, old, r.Config) {
				return RemoteView{}, ErrConfirmPassword
			}
			use, _ = m.remoteSecret(r.ID)
		}
		keeps, err := m.checkRemote(ctx, r, use)
		if err != nil {
			return RemoteView{}, err
		}
		r.KeepsTimes = keeps
	}
	if !r.KeepsTimes {
		if names := m.mirrorJobsOn(r.ID); len(names) > 0 {
			return RemoteView{}, fmt.Errorf("the server no longer keeps modification times, which the backups %s need", strings.Join(names, ", "))
		}
	}
	r.Updated = m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	if sec != nil {
		if err := m.putRemoteSecret(r.ID, *sec); err != nil {
			return RemoteView{}, err
		}
	}
	if err := m.st.db.Write(tableRemotes, r.ID, r); err != nil {
		return RemoteView{}, err
	}
	m.remotes[r.ID] = r
	m.forgetConfirmationsLocked(r.ID)
	for id, j := range m.jobs {
		if rid, _, ok := splitRemoteTarget(j.Target); ok && rid == r.ID {
			m.dropRepoLocked(id)
		}
	}
	return m.remoteViewLocked(r, r.Owner), nil
}

func (m *Manager) mirrorJobsOn(id string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var names []string
	for _, j := range m.jobs {
		if rid, _, ok := splitRemoteTarget(j.Target); ok && rid == id && j.Kind != KindVersioned {
			names = append(names, fmt.Sprintf("%q", j.Name))
		}
	}
	sort.Strings(names)
	return names
}

// RemoveRemote deletes a remote that no job uses. The backups on the
// server stay.
func (m *Manager) RemoveRemote(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.remotes[id]; !ok {
		return ErrNoRemote
	}
	var names []string
	for _, j := range m.jobs {
		if rid, _, ok := splitRemoteTarget(j.Target); ok && rid == id {
			names = append(names, fmt.Sprintf("%q", j.Name))
		}
	}
	if len(names) > 0 {
		sort.Strings(names)
		return fmt.Errorf("backups still use this server: %s; remove them or move them first", strings.Join(names, ", "))
	}
	if err := m.st.db.Delete(tableRemotes, id); err != nil {
		return err
	}
	if m.st.db.KeyExists(tableSecrets, remoteSecretKey(id)) {
		m.st.db.Delete(tableSecrets, remoteSecretKey(id))
	}
	for k := range m.usage {
		if strings.HasPrefix(k, id+"/") {
			delete(m.usage, k)
			m.st.db.Delete(tableUsage, k)
		}
	}
	delete(m.remotes, id)
	m.log.Info("backup server removed", "remote", id)
	return nil
}

// checkRemote connects to a remote, makes its folder and learns whether it
// keeps modification times.
func (m *Manager) checkRemote(ctx context.Context, r Remote, sec remote.Secret) (bool, error) {
	s, err := connect.Open(ctx, r.Config, sec, remote.Options{Dial: m.dialFor(r.Owner), Timeout: 20 * time.Second})
	if err != nil {
		return false, explainRemote(err)
	}
	defer s.Close()
	if err := connect.Prepare(ctx, s, true); err != nil {
		return false, explainRemote(err)
	}
	return connect.KeepsTimes(s), nil
}

// explainRemote words connection errors for the web app.
func explainRemote(err error) error {
	var hk *remote.HostKeyError
	var ce *remote.CertificateError
	switch {
	case errors.As(err, &hk) && hk.Expected != "":
		return fmt.Errorf("the server's host key changed (now %s): if the server was not reinstalled, someone may be in between; confirm the new key in the server's settings", hk.Fingerprint)
	case errors.As(err, &hk):
		return fmt.Errorf("confirm the server's host key first (%s)", hk.Fingerprint)
	case errors.As(err, &ce) && ce.Pinned != "":
		return fmt.Errorf("the server's certificate changed (now %s): confirm the new one in the server's settings", ce.Fingerprint)
	case errors.As(err, &ce):
		return fmt.Errorf("confirm the server's certificate first (%s)", ce.Fingerprint)
	case errors.Is(err, remote.ErrAuth):
		return errors.New("the server refused the user name or password")
	}
	// A refused local address is the whole story; the request around it
	// ("Propfind https://...") only hides it.
	var blocked *netguard.BlockedAddressError
	if errors.As(err, &blocked) {
		return blocked
	}
	return err
}

func (m *Manager) remoteSecret(id string) (remote.Secret, error) {
	var sealed string
	var sec remote.Secret
	if err := m.st.db.Read(tableSecrets, remoteSecretKey(id), &sealed); err != nil || sealed == "" {
		return sec, nil // no password: anonymous or open servers
	}
	err := m.seal.openValue(remoteSecretKey(id), sealed, &sec)
	return sec, err
}

func (m *Manager) putRemoteSecret(id string, sec remote.Secret) error {
	if sec.Empty() {
		if m.st.db.KeyExists(tableSecrets, remoteSecretKey(id)) {
			return m.st.db.Delete(tableSecrets, remoteSecretKey(id))
		}
		return nil
	}
	sealed, err := m.seal.sealValue(remoteSecretKey(id), sec)
	if err != nil {
		return err
	}
	return m.st.db.Write(tableSecrets, remoteSecretKey(id), sealed)
}

// remoteFor finds the remote of a target and checks that owner may use it.
// It returns the remote and the folder inside it the target names.
func (m *Manager) remoteFor(owner, target string) (Remote, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.remoteForLocked(owner, target)
}

func (m *Manager) remoteForLocked(owner, target string) (Remote, string, error) {
	id, folder, ok := splitRemoteTarget(target)
	if !ok {
		return Remote{}, "", fmt.Errorf("%q is not a server folder", target)
	}
	if err := checkRemoteFolder(folder); err != nil {
		return Remote{}, "", err
	}
	r, ok := m.remotes[id]
	if !ok || (r.Owner != owner && !r.Shared) {
		return Remote{}, "", ErrNoRemote
	}
	if r.Owner != owner {
		if !validUserFolder(owner) {
			return Remote{}, "", fmt.Errorf("the user name %q cannot be a folder name on a shared server", owner)
		}
		folder = joinFolder("users/"+owner, folder)
	}
	return r, folder, nil
}

func joinFolder(a, b string) string {
	switch {
	case a == "":
		return b
	case b == "":
		return a
	}
	return a + "/" + b
}

// openRemote opens a job's folder on a remote as owner: read-only unless
// write is set, which also makes the folder.
func (m *Manager) openRemote(ctx context.Context, owner, target string, write bool) (backend.Store, error) {
	r, folder, err := m.remoteFor(owner, target)
	if err != nil {
		return nil, err
	}
	if r.Vault != nil {
		return m.openVaultFor(ctx, r, owner, folder, write)
	}
	sec, err := m.remoteSecret(r.ID)
	if err != nil {
		return nil, errors.New("the saved password of the backup server cannot be read; enter it again in the server's settings")
	}
	cfg := r.Config
	cfg.Path = remote.Join(cfg.Path, folder)
	s, err := connect.Open(ctx, cfg, sec, remote.Options{Dial: m.dialFor(r.Owner)})
	if err != nil {
		return nil, fmt.Errorf("the backup server %q cannot be reached: %w", r.Name, explainRemote(err))
	}
	if err := connect.Prepare(ctx, s, write); err != nil {
		s.Close()
		if errors.Is(err, backend.ErrNotExist) {
			return nil, fmt.Errorf("the folder %q is missing on the backup server %q", folder, r.Name)
		}
		return nil, err
	}
	if !write {
		if t, ok := s.(backend.Tree); ok {
			return backend.ReadOnlyTree(t), nil
		}
		return backend.ReadOnlyStore(s), nil
	}
	if r.Owner != owner && r.Quota > 0 {
		q := &quotaStore{Store: s, m: m, key: r.ID + "/" + owner, quota: r.Quota}
		if t, ok := s.(backend.Tree); ok {
			return &quotaTree{quotaStore: q, tree: t}, nil
		}
		return q, nil
	}
	return s, nil
}

// openVaultFor is openRemote for a vault.
func (m *Manager) openVaultFor(ctx context.Context, r Remote, owner, folder string, write bool) (backend.Store, error) {
	s, err := m.openVault(ctx, r, folder)
	if err != nil {
		return nil, err
	}
	if !write {
		return backend.ReadOnlyStore(s), nil
	}
	if r.Owner != owner && r.Quota > 0 {
		return &quotaStore{Store: s, m: m, key: r.ID + "/" + owner, quota: r.Quota}, nil
	}
	return s, nil
}

// remoteLimit is the speed limit of a job's remote; 0 is none.
func (m *Manager) remoteLimit(j Job) int64 {
	id, _, ok := splitRemoteTarget(j.Target)
	if !ok {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.remotes[id].Limit
}

// RemoteUsage is the bytes user keeps on a shared remote.
func (m *Manager) RemoteUsage(id, user string) int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.usage[id+"/"+user]
}

// recountUsage lists a user's folder on a shared remote with a quota and
// saves its size, so a folder that already held backups is charged.
func (m *Manager) recountUsage(ctx context.Context, owner, target string) error {
	r, _, err := m.remoteFor(owner, target)
	if err != nil || r.Owner == owner || r.Quota == 0 {
		return err
	}
	area := RemotePrefix + r.ID
	s, err := m.openRemote(ctx, r.Owner, area+"/users/"+owner, true)
	if err != nil {
		return err
	}
	defer s.Close()
	var total int64
	if err := s.List(ctx, "", func(i backend.Info) error {
		total += i.Size
		return nil
	}); err != nil {
		return err
	}
	m.setUsage(r.ID+"/"+owner, total)
	return nil
}

func (m *Manager) addUsage(key string, delta int64) {
	if delta == 0 {
		return
	}
	m.mu.Lock()
	n := m.usage[key] + delta
	if n < 0 {
		n = 0
	}
	m.usage[key] = n
	m.mu.Unlock()
}

func (m *Manager) setUsage(key string, n int64) {
	m.mu.Lock()
	m.usage[key] = n
	m.mu.Unlock()
	m.saveUsage(key)
}

func (m *Manager) saveUsage(key string) {
	m.mu.Lock()
	n := m.usage[key]
	m.mu.Unlock()
	if err := m.st.db.Write(tableUsage, key, n); err != nil {
		m.log.Warn("could not save the space used on a backup server", "key", key, "error", err)
	}
}

func (m *Manager) haveUsage(key string, quota, more int64) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.usage[key]+more <= quota
}

// quotaStore charges writes to a user's quota on a shared remote, and saves
// the count when closed.
type quotaStore struct {
	backend.Store
	m     *Manager
	key   string
	quota int64
}

func (q *quotaStore) sizeOf(ctx context.Context, name string) int64 {
	info, err := q.Store.Stat(ctx, name)
	if err != nil || info.IsDir {
		return 0
	}
	return info.Size
}

func (q *quotaStore) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	old := q.sizeOf(ctx, name)
	if size > old && !q.m.haveUsage(q.key, q.quota, size-old) {
		return ErrRemoteQuota
	}
	if err := q.Store.Put(ctx, name, r, size); err != nil {
		return err
	}
	q.m.addUsage(q.key, size-old)
	return nil
}

func (q *quotaStore) Delete(ctx context.Context, name string) error {
	old := q.sizeOf(ctx, name)
	if err := q.Store.Delete(ctx, name); err != nil {
		return err
	}
	q.m.addUsage(q.key, -old)
	return nil
}

func (q *quotaStore) Close() error {
	q.m.saveUsage(q.key)
	return q.Store.Close()
}

// quotaTree is a quotaStore over a Tree.
type quotaTree struct {
	*quotaStore
	tree backend.Tree
}

func (q *quotaTree) MkdirAll(ctx context.Context, dir string) error {
	return q.tree.MkdirAll(ctx, dir)
}

func (q *quotaTree) Rename(ctx context.Context, from, to string) error {
	replaced := q.sizeOf(ctx, to)
	if err := q.tree.Rename(ctx, from, to); err != nil {
		return err
	}
	q.m.addUsage(q.key, -replaced)
	return nil
}

func (q *quotaTree) SetModTime(ctx context.Context, name string, t time.Time) error {
	return q.tree.SetModTime(ctx, name, t)
}

func (q *quotaTree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	return q.tree.ReadDir(ctx, dir)
}

func (q *quotaTree) RemoveDir(ctx context.Context, dir string) error {
	return q.tree.RemoveDir(ctx, dir)
}

var (
	_ backend.Store = (*quotaStore)(nil)
	_ backend.Tree  = (*quotaTree)(nil)
)
