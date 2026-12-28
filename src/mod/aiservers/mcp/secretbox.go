package mcp

/*
	secretbox.go

	Seals the keys of MCP servers with AES-256-GCM before they reach the
	database. The encryption key is a 0600 file outside of it, made on first
	use, so a copy of the database alone gives nobody's keys away. Every
	sealed text belongs to one server entry and opens nowhere else.
*/

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const keyFileName = "secret.key"

type secretBox struct {
	aead cipher.AEAD
}

// loadSecretBox reads the encryption key of a folder, or makes one. A key
// that is lost or damaged only costs the saved keys of the servers.
func loadSecretBox(dir string) (*secretBox, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	file := filepath.Join(dir, keyFileName)
	var key []byte
	content, err := os.ReadFile(file)
	if err == nil {
		if decoded, derr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(content))); derr == nil && len(decoded) == 32 {
			key = decoded
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	if key == nil {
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
	return &secretBox{aead: aead}, nil
}

// seal encrypts text for the entry named by owner.
func (s *secretBox) seal(text string, owner string) (string, error) {
	if text == "" {
		return "", nil
	}
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(s.aead.Seal(nonce, nonce, []byte(text), []byte(owner))), nil
}

// open reverses seal.
func (s *secretBox) open(sealed string, owner string) (string, error) {
	if sealed == "" {
		return "", nil
	}
	raw, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(raw) < s.aead.NonceSize() {
		return "", errors.New("the saved key is damaged")
	}
	size := s.aead.NonceSize()
	text, err := s.aead.Open(nil, raw[:size], raw[size:], []byte(owner))
	if err != nil {
		return "", errors.New("the saved key cannot be read")
	}
	return string(text), nil
}
