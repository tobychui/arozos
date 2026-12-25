package manager

import (
	"errors"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend/remote"
)

// A saved password or key never leaves ArozOS except for the server it was
// saved for. Before an edit of a remote may send it to another address, the
// user has to type their ArozOS password; the host checks it and records the
// confirmation here.

// confirmFor is how long a confirmation lasts: long enough to test the new
// address, trust its key and save.
const confirmFor = 5 * time.Minute

// ErrConfirmPassword: the saved secret of a remote would be sent to another
// server, which the user has not confirmed.
var ErrConfirmPassword = errors.New("confirm with your password before the saved password is sent to a new address")

// moveKey is one confirmation: who may send the secret of which remote where.
type moveKey struct {
	user, remote, scheme, address string
}

func moveKeyOf(user, id string, cfg remote.Config) moveKey {
	// The scheme counts too: the same host without TLS would get the
	// password unencrypted.
	return moveKey{user: user, remote: id, scheme: cfg.Scheme, address: strings.ToLower(cfg.Address())}
}

// ConfirmMove records that user proved who they are, to send the saved
// secret of the remote id to the server cfg describes.
func (m *Manager) ConfirmMove(user, id string, cfg remote.Config) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	for k, until := range m.confirmed {
		if !now.Before(until) {
			delete(m.confirmed, k)
		}
	}
	m.confirmed[moveKeyOf(user, id, cfg)] = now.Add(confirmFor)
}

// needsConfirm reports whether using the saved secret of old with cfg would
// send it to another server than the one it was saved for, without user
// having confirmed that.
func (m *Manager) needsConfirm(user string, old Remote, cfg remote.Config) bool {
	if old.Vault != nil {
		return false
	}
	was, now := moveKeyOf(user, old.ID, old.Config), moveKeyOf(user, old.ID, cfg)
	if was == now {
		return false
	}
	if sec, _ := m.remoteSecret(old.ID); sec.Empty() {
		return false // nothing saved to send
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	until, ok := m.confirmed[now]
	return !ok || !m.now().Before(until)
}

// forgetConfirmationsLocked drops what was confirmed for a remote.
func (m *Manager) forgetConfirmationsLocked(id string) {
	for k := range m.confirmed {
		if k.remote == id {
			delete(m.confirmed, k)
		}
	}
}
