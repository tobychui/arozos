package manager

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"imuslab.com/arozos/mod/backup/repo/crypto"
)

// tableSecrets holds the sealed passphrases of encrypted jobs.
const tableSecrets = "secrets"

// secretKeyFile is the key that seals them, in the data folder.
const secretKeyFile = "secret.key"

// ErrNoSecret: an encrypted job has no usable saved passphrase, such as
// after the key file was lost. SetSecret saves one again.
var ErrNoSecret = errors.New("the saved passphrase of this backup cannot be read; enter it again in the backup's settings")

// sealedSecret is what a job's secret holds before sealing.
type sealedSecret struct {
	Passphrase string `json:"passphrase,omitempty"`
	Recovery   []byte `json:"recovery,omitempty"`
}

// sealer seals secrets with AES-256-GCM under a key kept in a file next to
// backup.db. Someone who copies the data folder gets both, as with any
// secret a server must use on its own; the point is that secrets never
// sit in plain text in the database or reach a browser.
type sealer struct {
	aead cipher.AEAD
}

func openSealer(dir string) (*sealer, error) {
	path := filepath.Join(dir, secretKeyFile)
	key, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		key = make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return nil, err
		}
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return nil, fmt.Errorf("manager: secret key: %w", err)
		}
		_, werr := f.Write(key)
		if cerr := f.Close(); werr == nil {
			werr = cerr
		}
		if werr != nil {
			os.Remove(path)
			return nil, fmt.Errorf("manager: secret key: %w", werr)
		}
	} else if err != nil {
		return nil, fmt.Errorf("manager: secret key: %w", err)
	}
	if len(key) != 32 {
		return nil, errors.New("manager: the secret key file is damaged")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &sealer{aead: aead}, nil
}

// seal encrypts a secret for one job; the job id is bound in, so a sealed
// secret copied to another job does not open.
func (s *sealer) seal(jobID string, sec sealedSecret) (string, error) {
	return s.sealValue(jobID, sec)
}

func (s *sealer) open(jobID, sealed string) (sealedSecret, error) {
	var sec sealedSecret
	err := s.openValue(jobID, sealed, &sec)
	return sec, err
}

// sealValue encrypts v as JSON, bound to the key it is stored under.
func (s *sealer) sealValue(bound string, v any) (string, error) {
	plain, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	box := s.aead.Seal(nonce, nonce, plain, []byte(bound))
	return base64.StdEncoding.EncodeToString(box), nil
}

// openValue decrypts what sealValue sealed under the same key into v.
func (s *sealer) openValue(bound, sealed string, v any) error {
	box, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(box) < s.aead.NonceSize() {
		return ErrNoSecret
	}
	n := s.aead.NonceSize()
	plain, err := s.aead.Open(nil, box[:n], box[n:], []byte(bound))
	if err != nil {
		return ErrNoSecret
	}
	if err := json.Unmarshal(plain, v); err != nil {
		return ErrNoSecret
	}
	return nil
}

// secretOf returns the saved secret of a job.
func (m *Manager) secretOf(jobID string) (crypto.Secret, error) {
	var sealed string
	if err := m.st.db.Read(tableSecrets, jobID, &sealed); err != nil || sealed == "" {
		return crypto.Secret{}, ErrNoSecret
	}
	sec, err := m.seal.open(jobID, sealed)
	if err != nil {
		return crypto.Secret{}, err
	}
	return crypto.Secret{Passphrase: sec.Passphrase, Recovery: sec.Recovery}, nil
}

// putSecret saves a job's secret.
func (m *Manager) putSecret(jobID string, s crypto.Secret) error {
	sealed, err := m.seal.seal(jobID, sealedSecret{Passphrase: s.Passphrase, Recovery: s.Recovery})
	if err != nil {
		return err
	}
	return m.st.db.Write(tableSecrets, jobID, sealed)
}

func (m *Manager) deleteSecret(jobID string) {
	if m.st.db.KeyExists(tableSecrets, jobID) {
		m.st.db.Delete(tableSecrets, jobID)
	}
}
