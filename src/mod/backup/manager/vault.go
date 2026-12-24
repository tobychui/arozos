package manager

/*
	Peer vault

	Two ArozOS servers can keep backups for each other. The server that
	keeps them runs a vault (package peer): an administrator turns it on,
	picks a folder, and hands out invites. The other server's
	administrator pastes an invite into "Add server", which pairs the two:
	from then on the vault is a backup server like an SFTP share, with the
	kind "vault" (Remote.Vault). Every request is signed with this server's
	own key (peer.key in the data folder), which only the vault's list of
	paired servers trusts.

	Only encrypted versioned backups may go to a vault: the vault's
	administrator holds the files, and the encryption keeps them unreadable
	there and finds any change.
*/

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/manager/peer"
	"imuslab.com/arozos/mod/cluster/acn"
)

const tableVault = "vault"

// KindVault is the kind of a remote that is a vault on another server.
const KindVault = "vault"

// Keys of the vault table.
const (
	vaultSettingsKey = "settings"
	vaultPeerPrefix  = "peer/"
	vaultInvitePref  = "invite/"
)

// maxInviteLife is the longest an invite stays usable.
const maxInviteLife = 7 * 24 * time.Hour

// Errors of the vault.
var (
	ErrNoVaultPeer = errors.New("no such paired server")
	ErrVaultOff    = errors.New("this server does not keep backups for others; turn it on first")
)

// VaultSettings is how this server keeps backups for others.
type VaultSettings struct {
	Enabled bool   `json:"enabled"`
	ID      string `json:"id"`
	// Name is how paired servers see this vault.
	Name string `json:"name"`
	// Owner is the administrator whose drive holds Folder.
	Owner  string `json:"owner"`
	Folder string `json:"folder"`
	// URL is this server's address as the other servers reach it, put in
	// invites.
	URL string `json:"url"`
	// Quota is the space a new paired server gets; 0 is no limit.
	Quota int64 `json:"quota"`
}

type vaultInvite struct {
	Quota   int64     `json:"quota"`
	Created time.Time `json:"created"`
	Expires time.Time `json:"expires"`
}

// VaultPeerView is a paired server as the vault's administrator sees it.
type VaultPeerView struct {
	peer.Peer
	Used int64 `json:"used"`
}

// VaultView is the vault page.
type VaultView struct {
	VaultSettings
	Peers []VaultPeerView `json:"peers"`
	// Invites is how many invites are still open.
	Invites int `json:"invites"`
	// Problem says why the folder cannot be used now.
	Problem string `json:"problem,omitempty"`
	// Key is the fingerprint of this server's own key, which a vault it
	// pairs with lists.
	Key string `json:"key"`
}

// loadVault reads the vault's state.
func (m *Manager) loadVault() error {
	if !m.st.db.TableExists(tableVault) {
		if err := m.st.db.NewTable(tableVault); err != nil {
			return err
		}
	}
	m.vaultPeers = map[string]peer.Peer{}
	m.vaultInvites = map[string]vaultInvite{}
	if m.st.db.KeyExists(tableVault, vaultSettingsKey) {
		if err := m.st.db.Read(tableVault, vaultSettingsKey, &m.vault); err != nil {
			return err
		}
	}
	rows, err := m.st.db.ListTable(tableVault)
	if err != nil {
		return err
	}
	now := m.now()
	for _, kv := range rows {
		key := string(kv[0])
		switch {
		case strings.HasPrefix(key, vaultPeerPrefix):
			var p peer.Peer
			if err := decodeRow(kv[1], &p); err == nil && p.ID != "" {
				m.vaultPeers[p.ID] = p
			}
		case strings.HasPrefix(key, vaultInvitePref):
			var inv vaultInvite
			if err := decodeRow(kv[1], &inv); err == nil && now.Before(inv.Expires) {
				m.vaultInvites[strings.TrimPrefix(key, vaultInvitePref)] = inv
			} else {
				m.st.db.Delete(tableVault, key)
			}
		}
	}
	m.vaultSrv = peer.NewServer(vaultRegistry{m}, m.now)
	return nil
}

// VaultHandler serves other servers' requests to this vault, under
// peer.BasePath. Requests carry signatures, not sessions.
func (m *Manager) VaultHandler() http.Handler { return m.vaultSrv }

// peerKey is this server's own key, made on first use.
func (m *Manager) peerKey() (*acn.NodeKey, error) {
	m.keyMu.Lock()
	defer m.keyMu.Unlock()
	if m.key != nil {
		return m.key, nil
	}
	k, err := acn.LoadOrCreateNodeKey(filepath.Join(m.opts.DataDir, "peer.key"))
	if err != nil {
		return nil, fmt.Errorf("this server's key for vaults cannot be read: %w", err)
	}
	m.key = k
	return k, nil
}

// vaultRegistry gives the vault server the manager's state.
type vaultRegistry struct{ m *Manager }

func (r vaultRegistry) VaultID() string {
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	if !r.m.vault.Enabled {
		return ""
	}
	return r.m.vault.ID
}

func (r vaultRegistry) Root() (string, error) { return r.m.vaultRoot() }

func (r vaultRegistry) Peer(id string) (peer.Peer, bool) {
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	p, ok := r.m.vaultPeers[id]
	return p, ok
}

func (r vaultRegistry) Redeem(secret string, p peer.Peer) (peer.Peer, error) {
	m := r.m
	m.mu.Lock()
	defer m.mu.Unlock()
	hash := peer.HashSecret(secret)
	inv, ok := m.vaultInvites[hash]
	if !ok || !m.vault.Enabled {
		return peer.Peer{}, peer.ErrExpired
	}
	delete(m.vaultInvites, hash)
	m.st.db.Delete(tableVault, vaultInvitePref+hash)
	if !m.now().Before(inv.Expires) {
		return peer.Peer{}, peer.ErrExpired
	}
	p.ID = peer.NewID()
	p.Quota = inv.Quota
	p.Created = m.now()
	if err := m.st.db.Write(tableVault, vaultPeerPrefix+p.ID, p); err != nil {
		return peer.Peer{}, err
	}
	m.vaultPeers[p.ID] = p
	m.log.Info("server paired with the vault", "peer", p.ID, "name", p.Name, "host", p.Host)
	return p, nil
}

func (r vaultRegistry) Seen(id string, t time.Time) {
	m := r.m
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.vaultPeers[id]
	if !ok {
		return
	}
	p.Seen = t
	m.vaultPeers[id] = p
	m.st.db.Write(tableVault, vaultPeerPrefix+id, p)
}

// vaultRoot is the vault's folder on disk.
func (m *Manager) vaultRoot() (string, error) {
	m.mu.Lock()
	v := m.vault
	m.mu.Unlock()
	if !v.Enabled || v.Folder == "" {
		return "", ErrVaultOff
	}
	return m.vaultFolder(v.Owner, v.Folder)
}

// vaultFolder resolves a folder for the vault: one on a local disk the
// administrator may write.
func (m *Manager) vaultFolder(owner, folder string) (string, error) {
	loc, err := m.host.Resolve(owner, folder)
	if err != nil {
		return "", err
	}
	if loc.Folder.Local == "" {
		return "", errors.New("the vault's folder must be on a disk of this server, not on a network drive")
	}
	if loc.Folder.ReadOnly || (loc.Access != nil && !loc.Access.CanWrite(folder)) {
		return "", errors.New("the vault's folder cannot be written")
	}
	return loc.Folder.Local, nil
}

// inVault reports whether a folder on disk is inside the vault's folder,
// or holds it: backups of this server must not go there.
func (m *Manager) inVault(local string) bool {
	if local == "" {
		return false
	}
	root, err := m.vaultRoot()
	return err == nil && realOverlap(local, root)
}

// Vault is the vault page.
func (m *Manager) Vault() VaultView {
	m.mu.Lock()
	v := VaultView{VaultSettings: m.vault, Peers: []VaultPeerView{}}
	now := m.now()
	for _, inv := range m.vaultInvites {
		if now.Before(inv.Expires) {
			v.Invites++
		}
	}
	peers := make([]peer.Peer, 0, len(m.vaultPeers))
	for _, p := range m.vaultPeers {
		peers = append(peers, p)
	}
	m.mu.Unlock()
	sort.Slice(peers, func(a, b int) bool { return peers[a].Created.Before(peers[b].Created) })
	root := ""
	if v.Enabled {
		r, err := m.vaultFolder(v.Owner, v.Folder)
		if err != nil {
			v.Problem = err.Error()
		}
		root = r
	}
	for _, p := range peers {
		used := m.vaultSrv.Used(p.ID)
		if used < 0 {
			used = folderSize(root, p.ID)
		}
		v.Peers = append(v.Peers, VaultPeerView{Peer: p, Used: used})
	}
	if k, err := m.peerKey(); err == nil {
		v.Key = keyFingerprint(k.PublicKeyString())
	}
	return v
}

// keyFingerprint shortens a public key for people to compare.
func keyFingerprint(key string) string {
	if len(key) > 16 {
		key = key[:16]
	}
	var b strings.Builder
	for i, c := range key {
		if i > 0 && i%4 == 0 {
			b.WriteByte(' ')
		}
		b.WriteRune(c)
	}
	return b.String()
}

// folderSize adds up the files of a peer's folder; 0 when it is missing.
func folderSize(root, id string) int64 {
	if root == "" || !validVaultID(id) {
		return 0
	}
	var n int64
	filepath.WalkDir(filepath.Join(root, id), func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if fi, err := d.Info(); err == nil {
				n += fi.Size()
			}
		}
		return nil
	})
	return n
}

func validVaultID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for _, c := range id {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// SetVault changes how this server keeps backups for others; s.Owner is
// the administrator saving it, whose drive holds the folder.
func (m *Manager) SetVault(s VaultSettings) (VaultView, error) {
	s.Name = strings.TrimSpace(s.Name)
	s.Folder = cleanVPath(s.Folder)
	if s.Name == "" {
		return VaultView{}, errors.New("give the vault a name")
	}
	if s.Folder != "" {
		if err := checkVPath(s.Folder); err != nil {
			return VaultView{}, err
		}
	}
	if utf8.RuneCountInString(s.Name) > maxNameLength {
		return VaultView{}, fmt.Errorf("the name is longer than %d characters", maxNameLength)
	}
	if s.Quota < 0 {
		return VaultView{}, errors.New("the space must not be negative")
	}
	if s.URL != "" {
		u, err := peer.CleanURL(s.URL)
		if err != nil {
			return VaultView{}, err
		}
		s.URL = u
	}
	m.mu.Lock()
	old := m.vault
	m.mu.Unlock()
	if s.Enabled {
		if s.Folder == "" {
			return VaultView{}, errors.New("pick the folder for the backups of other servers")
		}
		if IsRemoteTarget(s.Folder) || !strings.Contains(s.Folder, ":/") {
			return VaultView{}, fmt.Errorf("%q is not a folder on a drive of this server", s.Folder)
		}
		if s.Folder != old.Folder || s.Owner != old.Owner || !old.Enabled {
			root, err := m.vaultFolder(s.Owner, s.Folder)
			if err != nil {
				return VaultView{}, err
			}
			if err := m.checkVaultFolder(root); err != nil {
				return VaultView{}, err
			}
			if err := os.MkdirAll(root, 0o755); err != nil {
				return VaultView{}, err
			}
		}
	} else if s.Folder == "" {
		s.Folder, s.Owner = old.Folder, old.Owner
	}
	s.ID = old.ID
	if s.ID == "" {
		s.ID = peer.NewID()
	}
	m.mu.Lock()
	if err := m.st.db.Write(tableVault, vaultSettingsKey, s); err != nil {
		m.mu.Unlock()
		return VaultView{}, err
	}
	m.vault = s
	m.mu.Unlock()
	if s.Enabled != old.Enabled {
		m.log.Info("vault switched", "enabled", s.Enabled, "folder", s.Folder)
	}
	return m.Vault(), nil
}

// checkVaultFolder refuses a vault folder that holds or lies inside a
// backup of this server.
func (m *Manager) checkVaultFolder(root string) error {
	m.mu.Lock()
	type place struct{ owner, path, name string }
	var places []place
	for _, j := range m.jobs {
		places = append(places, place{j.Owner, j.Target, j.Name})
		for _, c := range j.Copies {
			places = append(places, place{j.Owner, c.Target, j.Name})
		}
	}
	m.mu.Unlock()
	for _, p := range places {
		if IsRemoteTarget(p.path) {
			continue
		}
		if loc, err := m.host.Resolve(p.owner, p.path); err == nil && realOverlap(loc.Folder.Local, root) {
			return fmt.Errorf("the folder holds the backup %q, or lies inside it; pick a folder of its own", p.name)
		}
	}
	return nil
}

// VaultInvite makes an invite for one server, valid for life. quota is
// the space the server gets; -1 takes the vault's default.
func (m *Manager) VaultInvite(quota int64, life time.Duration) (string, time.Time, error) {
	if life <= 0 || life > maxInviteLife {
		life = 24 * time.Hour
	}
	k, err := m.peerKey()
	if err != nil {
		return "", time.Time{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	v := m.vault
	if !v.Enabled {
		return "", time.Time{}, ErrVaultOff
	}
	if v.URL == "" {
		return "", time.Time{}, errors.New("enter this server's address as the other server reaches it")
	}
	if quota < 0 {
		quota = v.Quota
	}
	now := m.now()
	inv := vaultInvite{Quota: quota, Created: now, Expires: now.Add(life)}
	secret := peer.NewSecret()
	hash := peer.HashSecret(secret)
	if err := m.st.db.Write(tableVault, vaultInvitePref+hash, inv); err != nil {
		return "", time.Time{}, err
	}
	m.vaultInvites[hash] = inv
	line := peer.Invite{URL: v.URL, Vault: v.ID, Key: k.PublicKeyString(), Secret: secret, Name: v.Name, Expires: inv.Expires.Unix()}.Encode()
	return line, inv.Expires, nil
}

// CancelVaultInvites withdraws every open invite.
func (m *Manager) CancelVaultInvites() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for hash := range m.vaultInvites {
		m.st.db.Delete(tableVault, vaultInvitePref+hash)
	}
	m.vaultInvites = map[string]vaultInvite{}
}

// SetVaultPeer renames a paired server or changes its space.
func (m *Manager) SetVaultPeer(id, name string, quota int64) error {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > maxNameLength {
		return errors.New("give the server a name")
	}
	if quota < 0 {
		return errors.New("the space must not be negative")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.vaultPeers[id]
	if !ok {
		return ErrNoVaultPeer
	}
	p.Name, p.Quota = name, quota
	if err := m.st.db.Write(tableVault, vaultPeerPrefix+id, p); err != nil {
		return err
	}
	m.vaultPeers[id] = p
	return nil
}

// RevokeVaultPeer unpairs a server: its requests are refused from now on.
// With deleteData its backups on this server are deleted as well.
func (m *Manager) RevokeVaultPeer(id string, deleteData bool) error {
	m.mu.Lock()
	p, ok := m.vaultPeers[id]
	if !ok {
		m.mu.Unlock()
		return ErrNoVaultPeer
	}
	if err := m.st.db.Delete(tableVault, vaultPeerPrefix+id); err != nil {
		m.mu.Unlock()
		return err
	}
	delete(m.vaultPeers, id)
	m.mu.Unlock()
	m.vaultSrv.Forget(id)
	m.log.Info("server unpaired from the vault", "peer", id, "name", p.Name, "deleted", deleteData)
	if !deleteData {
		return nil
	}
	root, err := m.vaultRoot()
	if err != nil {
		return fmt.Errorf("the server was unpaired, but its backups could not be deleted: %w", err)
	}
	if !validVaultID(id) {
		return nil
	}
	if err := os.RemoveAll(filepath.Join(root, id)); err != nil {
		return fmt.Errorf("the server was unpaired, but its backups could not all be deleted: %w", err)
	}
	return nil
}

/*
	The other side: a vault as a backup server
*/

// PairVault redeems an invite and saves the vault as a backup server of
// r.Owner, an administrator. certPin trusts a self-signed certificate.
// A failure comes as a RemoteTest, which names a certificate to confirm.
func (m *Manager) PairVault(ctx context.Context, r Remote, invite, certPin string) (RemoteView, RemoteTest) {
	if r.Owner == "" {
		return RemoteView{}, RemoteTest{Error: "a server needs an owner"}
	}
	inv, err := peer.ParseInvite(invite)
	if err != nil {
		return RemoteView{}, RemoteTest{Error: err.Error()}
	}
	if r.Name == "" {
		r.Name = inv.Name
	}
	r.Vault = &peer.Link{}
	if err := r.validate(); err != nil {
		return RemoteView{}, RemoteTest{Error: err.Error()}
	}
	m.mu.Lock()
	for _, o := range m.remotes {
		if o.Vault != nil && o.Vault.Vault == inv.Vault {
			m.mu.Unlock()
			return RemoteView{}, RemoteTest{Error: fmt.Sprintf("this server is paired with that vault already, as %q", o.Name)}
		}
	}
	vaultID := m.vault.ID
	m.mu.Unlock()
	if inv.Vault == vaultID {
		return RemoteView{}, RemoteTest{Error: "this is the invite of this server's own vault; paste it on the other server"}
	}
	key, err := m.peerKey()
	if err != nil {
		return RemoteView{}, RemoteTest{Error: err.Error()}
	}
	name := m.opts.HostName
	if name == "" {
		name = "ArozOS"
	}
	pctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	link, _, err := peer.Pair(pctx, inv, name, m.opts.HostName, certPin, key, peer.Options{Dial: m.dialFor(r.Owner), Timeout: 20 * time.Second})
	if err != nil {
		return RemoteView{}, testFailure(err)
	}
	r.Vault = &link
	r.KeepsTimes = false
	r.ID = newID()
	r.Created = m.now()
	r.Updated = r.Created
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return RemoteView{}, RemoteTest{Error: ErrClosed.Error()}
	}
	if err := m.st.db.Write(tableRemotes, r.ID, r); err != nil {
		return RemoteView{}, RemoteTest{Error: err.Error()}
	}
	m.remotes[r.ID] = r
	m.log.Info("paired with a vault", "remote", r.ID, "owner", r.Owner, "vault", link.Vault)
	return m.remoteViewLocked(r, r.Owner), RemoteTest{OK: true}
}

// openVault opens folder of this server's space on a paired vault.
func (m *Manager) openVault(ctx context.Context, r Remote, folder string) (backend.Store, error) {
	key, err := m.peerKey()
	if err != nil {
		return nil, err
	}
	return peer.Open(*r.Vault, key, folder, peer.Options{Dial: m.dialFor(r.Owner)})
}

// checkVault connects to a paired vault.
func (m *Manager) checkVault(ctx context.Context, r Remote) RemoteTest {
	s, err := m.openVault(ctx, r, "")
	if err != nil {
		return RemoteTest{Error: err.Error()}
	}
	defer s.Close()
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if _, err := s.(*peer.Client).Space(tctx); err != nil {
		return testFailure(err)
	}
	return RemoteTest{OK: true}
}

// TestVault connects to a vault remote of owner, with certPin in place of
// the saved pin when it is set.
func (m *Manager) TestVault(ctx context.Context, owner, id, certPin string) RemoteTest {
	m.mu.Lock()
	r, ok := m.remotes[id]
	m.mu.Unlock()
	if !ok || r.Owner != owner || r.Vault == nil {
		return RemoteTest{Error: ErrNoRemote.Error()}
	}
	link := *r.Vault
	if certPin != "" {
		link.CertPin = certPin
	}
	r.Vault = &link
	return m.checkVault(ctx, r)
}

// VaultSpace is what this server keeps on a paired vault and may keep.
func (m *Manager) VaultSpace(ctx context.Context, owner, id string) (peer.Space, error) {
	m.mu.Lock()
	r, ok := m.remotes[id]
	m.mu.Unlock()
	if !ok || r.Owner != owner || r.Vault == nil {
		return peer.Space{}, ErrNoRemote
	}
	s, err := m.openVault(ctx, r, "")
	if err != nil {
		return peer.Space{}, err
	}
	defer s.Close()
	return s.(*peer.Client).Space(ctx)
}

// checkVaultTarget refuses a backup on a vault unless it is an encrypted
// versioned one.
func (m *Manager) checkVaultTarget(owner, target string, encrypted bool) error {
	if !IsRemoteTarget(target) {
		return nil
	}
	r, _, err := m.remoteFor(owner, target)
	if err != nil || r.Vault == nil {
		return nil
	}
	if !encrypted {
		return errors.New("a vault on another server holds encrypted versioned backups only, so its administrator cannot read them")
	}
	return nil
}

// decodeRow reads a JSON row of the vault table.
func decodeRow(b []byte, v any) error { return json.Unmarshal(b, v) }
