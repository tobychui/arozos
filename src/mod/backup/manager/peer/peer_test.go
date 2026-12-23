package peer

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/remote"
	"imuslab.com/arozos/mod/cluster/acn"
)

// testRegistry is a vault's state in memory.
type testRegistry struct {
	mu      sync.Mutex
	vault   string
	root    string
	peers   map[string]Peer
	secrets map[string]int64 // hash -> quota
}

func (r *testRegistry) VaultID() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.vault
}
func (r *testRegistry) Root() (string, error) {
	if r.root == "" {
		return "", errors.New("unmounted")
	}
	return r.root, nil
}
func (r *testRegistry) Peer(id string) (Peer, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.peers[id]
	return p, ok
}
func (r *testRegistry) Redeem(secret string, p Peer) (Peer, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	q, ok := r.secrets[HashSecret(secret)]
	if !ok {
		return Peer{}, ErrExpired
	}
	delete(r.secrets, HashSecret(secret))
	p.ID, p.Quota, p.Created = NewID(), q, time.Now()
	r.peers[p.ID] = p
	return p, nil
}
func (r *testRegistry) Seen(id string, t time.Time) {}

type vault struct {
	reg *testRegistry
	srv *Server
	web *httptest.Server
	key *acn.NodeKey
}

func newVault(t *testing.T) *vault {
	t.Helper()
	key, err := acn.GenerateNodeKey()
	if err != nil {
		t.Fatal(err)
	}
	reg := &testRegistry{vault: NewID(), root: t.TempDir(), peers: map[string]Peer{}, secrets: map[string]int64{}}
	srv := NewServer(reg, nil)
	mux := http.NewServeMux()
	mux.Handle(BasePath+"/", srv)
	web := httptest.NewServer(mux)
	t.Cleanup(web.Close)
	return &vault{reg: reg, srv: srv, web: web, key: key}
}

func (v *vault) invite(quota int64) Invite {
	secret := NewSecret()
	v.reg.mu.Lock()
	v.reg.secrets[HashSecret(secret)] = quota
	v.reg.mu.Unlock()
	return Invite{URL: v.web.URL, Vault: v.reg.vault, Key: v.key.PublicKeyString(), Secret: secret, Name: "Vault", Expires: time.Now().Add(time.Hour).Unix()}
}

// pair pairs a new peer and opens folder of its space.
func (v *vault) pair(t *testing.T, quota int64, folder string) (*Client, Link, *acn.NodeKey) {
	t.Helper()
	key, err := acn.GenerateNodeKey()
	if err != nil {
		t.Fatal(err)
	}
	link, _, err := Pair(context.Background(), v.invite(quota), "Office", "office.local", "", key, Options{})
	if err != nil {
		t.Fatalf("pair: %v", err)
	}
	c, err := Open(link, key, folder, Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c, link, key
}

func TestInviteRoundTrip(t *testing.T) {
	in := Invite{URL: "https://nas.example.com:8443", Vault: "ab12", Key: "k", Secret: "s", Name: "NAS", Expires: 99}
	line := in.Encode()
	if !strings.HasPrefix(line, invitePrefix) {
		t.Fatalf("invite %q lacks its prefix", line)
	}
	// Pasted invites come with line breaks and spaces.
	got, err := ParseInvite("  " + line[:20] + "\n " + line[20:] + "\n")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if got != in {
		t.Errorf("got %+v, want %+v", got, in)
	}
	bad := []string{"", "hello", invitePrefix + "!!", invitePrefix + "e30",
		Invite{URL: "ftp://x", Vault: "a", Key: "k", Secret: "s"}.Encode(),
		Invite{URL: "https://x", Vault: "", Key: "k", Secret: "s"}.Encode()}
	for _, b := range bad {
		if _, err := ParseInvite(b); err == nil {
			t.Errorf("ParseInvite(%q) accepted", b)
		}
	}
}

func TestCleanURL(t *testing.T) {
	cases := []struct {
		in, want string
		ok       bool
	}{
		{"https://nas.example.com/", "https://nas.example.com", true},
		{" http://10.0.0.2:8080 ", "http://10.0.0.2:8080", true},
		{"https://example.com/aroz/", "https://example.com/aroz", true},
		{"nas.example.com", "", false},
		{"https://user:pw@nas", "", false},
		{"https://nas/?x=1", "", false},
		{"javascript:alert(1)", "", false},
	}
	for _, c := range cases {
		got, err := CleanURL(c.in)
		if (err == nil) != c.ok || got != c.want {
			t.Errorf("CleanURL(%q) = %q, %v; want %q ok=%v", c.in, got, err, c.want, c.ok)
		}
	}
}

func TestConformance(t *testing.T) {
	v := newVault(t)
	backendtest.RunStore(t, func(t *testing.T) backend.Store {
		c, _, _ := v.pair(t, 0, "suite")
		return c
	})
}

func TestPairing(t *testing.T) {
	v := newVault(t)
	inv := v.invite(0)
	key, _ := acn.GenerateNodeKey()
	ctx := context.Background()
	if _, _, err := Pair(ctx, inv, "Office", "", "", key, Options{}); err != nil {
		t.Fatalf("pair: %v", err)
	}
	// An invite works once.
	if _, _, err := Pair(ctx, inv, "Office", "", "", key, Options{}); !errors.Is(err, ErrExpired) {
		t.Errorf("second use: %v, want ErrExpired", err)
	}
	// An invite for another vault at the address is refused.
	other := v.invite(0)
	other.Vault = "ffff"
	if _, _, err := Pair(ctx, other, "Office", "", "", key, Options{}); err == nil {
		t.Error("an invite naming another vault was accepted")
	}
}

func TestSelfSignedVault(t *testing.T) {
	key, _ := acn.GenerateNodeKey()
	reg := &testRegistry{vault: NewID(), root: t.TempDir(), peers: map[string]Peer{}, secrets: map[string]int64{}}
	mux := http.NewServeMux()
	mux.Handle(BasePath+"/", NewServer(reg, nil))
	web := httptest.NewTLSServer(mux)
	defer web.Close()
	v := &vault{reg: reg, web: web, key: key}
	peerKey, _ := acn.GenerateNodeKey()
	ctx := context.Background()
	inv := v.invite(0)
	_, _, err := Pair(ctx, inv, "Office", "", "", peerKey, Options{})
	var ce *remote.CertificateError
	if !errors.As(err, &ce) {
		t.Fatalf("unpinned self-signed vault: %v, want a CertificateError", err)
	}
	// The invite was not used up by the refused connection.
	link, _, err := Pair(ctx, inv, "Office", "", ce.Fingerprint, peerKey, Options{})
	if err != nil {
		t.Fatalf("pinned pair: %v", err)
	}
	c, err := Open(link, peerKey, "", Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err := c.Put(ctx, "a", strings.NewReader("x"), 1); err != nil {
		t.Errorf("put over pinned TLS: %v", err)
	}
	link.CertPin = strings.Repeat("ab", 32)
	other, _ := Open(link, peerKey, "", Options{})
	defer other.Close()
	if _, err := other.Stat(ctx, "a"); !errors.As(err, &ce) {
		t.Errorf("wrong pin: %v, want a CertificateError", err)
	}
}

func TestRequestsMustBeSigned(t *testing.T) {
	v := newVault(t)
	c, link, _ := v.pair(t, 0, "")
	ctx := context.Background()
	if err := c.Put(ctx, "a", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	// No signature.
	resp, err := http.Get(v.web.URL + BasePath + "/get?name=a&off=0&len=1")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("unsigned request: %s", resp.Status)
	}
	// Another key claiming the peer's id.
	thief, _ := acn.GenerateNodeKey()
	tc, _ := Open(link, thief, "", Options{})
	if _, err := tc.Stat(ctx, "a"); err == nil {
		t.Error("a request signed with another key was accepted")
	}
	// A peer the vault forgot.
	v.reg.mu.Lock()
	delete(v.reg.peers, link.Peer)
	v.reg.mu.Unlock()
	if _, err := c.Stat(ctx, "a"); !errors.Is(err, ErrNotPaired) {
		t.Errorf("revoked peer: %v, want ErrNotPaired", err)
	}
	// A vault that was switched off.
	v.reg.mu.Lock()
	v.reg.vault = ""
	v.reg.mu.Unlock()
	if _, err := c.Stat(ctx, "a"); !errors.Is(err, ErrVaultOff) {
		t.Errorf("vault off: %v, want ErrVaultOff", err)
	}
}

func TestPeersAreApart(t *testing.T) {
	v := newVault(t)
	a, la, _ := v.pair(t, 0, "")
	b, lb, _ := v.pair(t, 0, "")
	ctx := context.Background()
	if err := a.Put(ctx, "secret", strings.NewReader("mine"), 4); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Stat(ctx, "secret"); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("peer b sees peer a's object: %v", err)
	}
	for _, name := range []string{"../" + la.Peer + "/secret", "/" + la.Peer + "/secret", "..", "a/../../x"} {
		if _, err := b.Stat(ctx, name); err == nil {
			t.Errorf("peer b reached %q", name)
		}
	}
	if _, err := os.Stat(filepath.Join(v.reg.root, la.Peer, "secret")); err != nil {
		t.Errorf("object not in its peer's folder: %v", err)
	}
	if la.Peer == lb.Peer {
		t.Error("two peers got the same id")
	}
}

func TestLargeObjects(t *testing.T) {
	v := newVault(t)
	c, _, _ := v.pair(t, 0, "big")
	ctx := context.Background()
	data := make([]byte, 2*ChunkSize+12345)
	rand.Read(data)
	if err := c.Put(ctx, "pack", bytes.NewReader(data), int64(len(data))); err != nil {
		t.Fatalf("put: %v", err)
	}
	// Size unknown: the client spools to learn it.
	if err := c.Put(ctx, "pack2", io.MultiReader(bytes.NewReader(data[:ChunkSize+1])), -1); err != nil {
		t.Fatalf("put of unknown size: %v", err)
	}
	cases := []struct{ off, n int64 }{{0, -1}, {ChunkSize - 10, 20}, {ChunkSize, ChunkSize + 5}, {int64(len(data)) - 3, 3}, {int64(len(data)), 0}}
	for _, cs := range cases {
		rc, err := c.Get(ctx, "pack", cs.off, cs.n)
		if err != nil {
			t.Fatalf("get %d+%d: %v", cs.off, cs.n, err)
		}
		got, err := io.ReadAll(rc)
		rc.Close()
		end := int64(len(data))
		if cs.n >= 0 {
			end = cs.off + cs.n
		}
		if err != nil || !bytes.Equal(got, data[cs.off:end]) {
			t.Errorf("get %d+%d: %d bytes, %v", cs.off, cs.n, len(got), err)
		}
	}
	if _, err := c.Get(ctx, "pack", int64(len(data))+1, 1); !errors.Is(err, backend.ErrRange) {
		t.Errorf("range past the end: %v", err)
	}
	// A wrong declared size is caught.
	if err := c.Put(ctx, "short", bytes.NewReader(data[:10]), 11); !errors.Is(err, backend.ErrSizeMismatch) {
		t.Errorf("short reader: %v", err)
	}
	if err := c.Put(ctx, "long", bytes.NewReader(data[:12]), 11); !errors.Is(err, backend.ErrSizeMismatch) {
		t.Errorf("long reader: %v", err)
	}
	if _, err := c.Stat(ctx, "short"); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("a failed put left an object: %v", err)
	}
}

func TestQuota(t *testing.T) {
	v := newVault(t)
	c, link, _ := v.pair(t, 100, "")
	ctx := context.Background()
	if err := c.Put(ctx, "a", bytes.NewReader(make([]byte, 60)), 60); err != nil {
		t.Fatal(err)
	}
	if err := c.Put(ctx, "b", bytes.NewReader(make([]byte, 60)), 60); !errors.Is(err, ErrQuota) {
		t.Errorf("over quota: %v, want ErrQuota", err)
	}
	// Replacing an object counts only the difference.
	if err := c.Put(ctx, "a", bytes.NewReader(make([]byte, 90)), 90); err != nil {
		t.Errorf("replace within quota: %v", err)
	}
	sp, err := c.Space(ctx)
	if err != nil || sp.Used != 90 || sp.Quota != 100 {
		t.Errorf("space = %+v, %v", sp, err)
	}
	if err := c.Delete(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if got := v.srv.Used(link.Peer); got != 0 {
		t.Errorf("used after delete = %d", got)
	}
}

func TestUploadOutOfStep(t *testing.T) {
	v := newVault(t)
	c, _, _ := v.pair(t, 0, "")
	ctx := context.Background()
	// A middle piece with no start is refused.
	q := map[string][]string{"name": {"x"}, "upload": {"abcd"}, "off": {"10"}, "size": {"20"}, "sum": {strings.Repeat("0", 64)}}
	err := c.json(ctx, http.MethodPost, "put", q, []byte("0123456789"), nil)
	if err == nil {
		t.Error("a piece out of step was accepted")
	}
	// A whole object whose hash does not match is refused.
	q = map[string][]string{"name": {"y"}, "upload": {"abce"}, "off": {"0"}, "size": {"3"}, "sum": {strings.Repeat("0", 64)}}
	if err := c.json(ctx, http.MethodPost, "put", q, []byte("abc"), nil); err == nil {
		t.Error("a damaged object was accepted")
	}
	if _, err := c.Stat(ctx, "y"); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("damaged object stored: %v", err)
	}
}
