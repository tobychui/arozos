package actdir

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
)

/*
	seal.go

	Passwords of service accounts. The directory server keeps only a hash of
	them. A joined server has to send its password, so it keeps it sealed
	with AES-256-GCM; the key is a file of its own, so a copy of the database
	alone gives nothing away.
*/

const sealKeyFile = "secret.key"

type sealer struct{ aead cipher.AEAD }

func loadSealer(folder string) (*sealer, error) {
	file := filepath.Join(folder, sealKeyFile)
	var key []byte
	if content, err := os.ReadFile(file); err == nil {
		if decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(content))); err == nil && len(decoded) == 32 {
			key = decoded
		}
	}
	if key == nil {
		//Without its key a joined server only has to join again
		key = make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return nil, err
		}
		if err := os.WriteFile(file, []byte(base64.StdEncoding.EncodeToString(key)), 0600); err != nil {
			return nil, err
		}
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &sealer{aead}, nil
}

func (s *sealer) seal(secret string) (string, error) {
	if secret == "" {
		return "", nil
	}
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(s.aead.Seal(nonce, nonce, []byte(secret), nil)), nil
}

func (s *sealer) open(sealed string) (string, error) {
	if sealed == "" {
		return "", nil
	}
	raw, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(raw) < s.aead.NonceSize() {
		return "", errors.New("the saved password is damaged")
	}
	secret, err := s.aead.Open(nil, raw[:s.aead.NonceSize()], raw[s.aead.NonceSize():], nil)
	if err != nil {
		return "", errors.New("the saved password cannot be opened")
	}
	return string(secret), nil
}

// passwordLetters leaves out the ones that are easy to mix up
const passwordLetters = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

const servicePasswordLength = 28

// newServicePassword makes a password nobody can guess (about 160 bits)
func newServicePassword() (string, error) {
	out := make([]byte, servicePasswordLength)
	for i := range out {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(passwordLetters))))
		if err != nil {
			return "", err
		}
		out[i] = passwordLetters[n.Int64()]
	}
	return string(out), nil
}

// hashServicePassword is enough for passwords made by newServicePassword,
// which are too long to be guessed from their hash
func hashServicePassword(password string) string {
	sum := sha256.Sum256([]byte(password))
	return hex.EncodeToString(sum[:])
}

func sameHash(a, b string) bool {
	return a != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
