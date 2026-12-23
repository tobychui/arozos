// Package peer lets one ArozOS server keep backups for another: a vault.
//
// The server that keeps them (the vault) gives the other one an invite, a
// line of text holding its address, its id, its public key and a one-time
// secret. The other server (the peer) redeems it with its own public key
// and from then on signs every request with it, with the request signing
// of the cluster protocol (mod/cluster/acn), against the vault's list of
// paired peers instead of a cluster's members. Each peer has a folder of
// its own on the vault and a quota.
//
// The protocol is a small object store, the methods of backend.Store: stat,
// list, get and put in pieces of at most ChunkSize, so it passes proxies
// such as Cloudflare, and delete. The vault never sees what it keeps:
// Backup Center sends only encrypted versioned backups there, which also
// find any damage or tampering by their own checks.
package peer

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

// BasePath is where a vault serves the protocol.
const BasePath = "/backup/peer"

// ChunkSize is the most a single request or response carries.
const ChunkSize = 4 << 20

// invitePrefix starts every invite, so a pasted line is recognised.
const invitePrefix = "arozvault1:"

// Errors of the protocol.
var (
	ErrBadInvite = errors.New("this is not a vault invite; copy the whole line from the vault's Backup Center")
	ErrExpired   = errors.New("the invite has expired or was used already; ask for a new one")
	ErrQuota     = errors.New("the vault has no room left for this server")
	ErrNotPaired = errors.New("the vault does not know this server (any more); pair it again with a new invite")
	ErrVaultOff  = errors.New("the server no longer keeps backups for others")
	// ErrUnavailable: the vault's folder cannot be reached now, such as
	// a disk that is not mounted. Runs wait and try again.
	ErrUnavailable = errors.New("the vault's disk is not available right now")
)

// UploadsFolder, inside a vault's folder, holds objects that are still
// arriving in pieces. Peer folders are named by hex ids, so it never
// clashes with one.
const UploadsFolder = ".uploads"

// Invite is what a vault hands out for pairing.
type Invite struct {
	// URL is the vault's address, such as https://nas.example.com.
	URL string `json:"url"`
	// Vault is the vault's id, which every signed request names.
	Vault string `json:"vault"`
	// Key is the vault's public key.
	Key string `json:"key"`
	// Secret proves the invite; the vault keeps only its hash.
	Secret  string `json:"secret"`
	Name    string `json:"name"` // the vault's name
	Expires int64  `json:"exp"`  // Unix time
}

// Encode turns an invite into the line an admin copies.
func (i Invite) Encode() string {
	b, _ := json.Marshal(i)
	return invitePrefix + base64.RawURLEncoding.EncodeToString(b)
}

// ParseInvite reads a pasted invite.
func ParseInvite(s string) (Invite, error) {
	s = strings.Join(strings.Fields(s), "")
	rest, ok := strings.CutPrefix(s, invitePrefix)
	if !ok {
		return Invite{}, ErrBadInvite
	}
	b, err := base64.RawURLEncoding.DecodeString(rest)
	if err != nil || len(b) > 4096 {
		return Invite{}, ErrBadInvite
	}
	var i Invite
	if err := json.Unmarshal(b, &i); err != nil || i.Vault == "" || i.Key == "" || i.Secret == "" {
		return Invite{}, ErrBadInvite
	}
	if _, err := CleanURL(i.URL); err != nil {
		return Invite{}, err
	}
	return i, nil
}

// CleanURL checks a vault address: http or https, a host, no query.
func CleanURL(s string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(s))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("%q is not the address of a server, such as https://nas.example.com", s)
	}
	return strings.TrimRight(u.Scheme+"://"+u.Host+u.Path, "/"), nil
}

// NewSecret returns a random invite secret.
func NewSecret() string {
	b := make([]byte, 32)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// HashSecret is what a vault keeps of a secret.
func HashSecret(secret string) string {
	h := sha256.Sum256([]byte("arozvault invite\x00" + secret))
	return hex.EncodeToString(h[:])
}

// NewID returns a random id for a vault or a peer.
func NewID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// pairRequest redeems an invite.
type pairRequest struct {
	Secret string `json:"secret"`
	Name   string `json:"name"` // the peer's name, as its admin typed it
	Key    string `json:"key"`  // the peer's public key
	Host   string `json:"host"` // the peer's host name, for the vault's list
}

// PairResult is what a vault answers a redeemed invite with.
type PairResult struct {
	Peer  string `json:"peer"`  // the id the peer signs as
	Vault string `json:"vault"` // the vault's id
	Name  string `json:"name"`  // the vault's name
	Quota int64  `json:"quota"` // bytes; 0 is no limit
}

// Space is what a peer may still store.
type Space struct {
	Used  int64 `json:"used"`
	Quota int64 `json:"quota"` // 0 is no limit
}

// wireInfo is an object in answers.
type wireInfo struct {
	Name    string    `json:"name"`
	Size    int64     `json:"size"`
	ModTime time.Time `json:"mtime"`
}

type listPage struct {
	Items []wireInfo `json:"items"`
	Next  string     `json:"next,omitempty"` // pass as after for the next page
}

// wireError is an error answer.
type wireError struct {
	Error string `json:"error"`
	Code  string `json:"code"`
}

// Error codes, mapped to backend errors by the client.
const (
	codeNotExist    = "notExist"
	codeInvalid     = "invalidName"
	codeRange       = "range"
	codeQuota       = "quota"
	codeNotPaired   = "notPaired"
	codeOff         = "off"
	codeExpired     = "expired"
	codeBad         = "bad"
	codeIsDir       = "isDir"
	codeUnavailable = "unavailable"
)

// headerSum carries the SHA-256 of a chunk in get answers.
const headerSum = "X-Aroz-Sha256"
