package peer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/remote"
	"imuslab.com/arozos/mod/cluster/acn"
)

// Link is what a peer keeps of a vault it paired with.
type Link struct {
	URL   string `json:"url"`
	Vault string `json:"vault"`
	Peer  string `json:"peer"` // the id this server signs as
	Key   string `json:"key"`  // the vault's public key
	Name  string `json:"name,omitempty"`
	// CertPin is the SHA-256 (hex) of a self-signed certificate to accept.
	// A certificate that is neither trusted by the system nor pinned gives
	// a *remote.CertificateError, as for backup servers.
	CertPin string `json:"certPin,omitempty"`
}

// Options tune a client.
type Options struct {
	// Dial opens connections; nil dials directly.
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	// Timeout bounds each request that makes no progress; 0 is 60 s.
	Timeout time.Duration
}

func httpClient(link Link, opts Options) *http.Client {
	tr := &http.Transport{
		Proxy:                 nil,
		DialContext:           opts.Dial,
		TLSHandshakeTimeout:   20 * time.Second,
		ResponseHeaderTimeout: opts.Timeout,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   4,
	}
	if tr.ResponseHeaderTimeout == 0 {
		tr.ResponseHeaderTimeout = 60 * time.Second
	}
	if u, err := url.Parse(link.URL); err == nil && u.Scheme == "https" {
		tr.TLSClientConfig = remote.Config{Host: u.Hostname(), CertPin: link.CertPin}.TLSConfig()
	}
	return &http.Client{Transport: tr}
}

// Pair redeems an invite as this server, named name, with its key.
// certPin accepts a self-signed certificate of the vault.
func Pair(ctx context.Context, inv Invite, name, host, certPin string, key *acn.NodeKey, opts Options) (Link, PairResult, error) {
	base, err := CleanURL(inv.URL)
	if err != nil {
		return Link{}, PairResult{}, err
	}
	link := Link{URL: base, Vault: inv.Vault, Key: inv.Key, Name: inv.Name, CertPin: certPin}
	body, _ := json.Marshal(pairRequest{Secret: inv.Secret, Name: name, Key: key.PublicKeyString(), Host: host})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+BasePath+"/pair", bytes.NewReader(body))
	if err != nil {
		return Link{}, PairResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	hc := httpClient(link, opts)
	defer hc.CloseIdleConnections()
	resp, err := hc.Do(req)
	if err != nil {
		return Link{}, PairResult{}, fmt.Errorf("the vault cannot be reached: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Link{}, PairResult{}, answerError(resp)
	}
	var res PairResult
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&res); err != nil || res.Peer == "" || !validID(res.Peer) {
		return Link{}, PairResult{}, errors.New("the vault gave an answer that is not understood")
	}
	if res.Vault != inv.Vault {
		return Link{}, PairResult{}, errors.New("the server at this address is not the vault of the invite")
	}
	link.Peer = res.Peer
	return link, res, nil
}

// answerError reads an error answer.
func answerError(resp *http.Response) error {
	var we wireError
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&we)
	switch we.Code {
	case codeNotExist:
		return backend.ErrNotExist
	case codeInvalid:
		return fmt.Errorf("%w: %s", backend.ErrInvalidName, we.Error)
	case codeRange:
		return backend.ErrRange
	case codeIsDir:
		return backend.ErrIsDir
	case codeQuota:
		return ErrQuota
	case codeNotPaired:
		return ErrNotPaired
	case codeOff:
		return ErrVaultOff
	case codeExpired:
		return ErrExpired
	case codeUnavailable:
		return ErrUnavailable
	}
	if we.Error != "" {
		return fmt.Errorf("the vault refused: %s", we.Error)
	}
	if resp.StatusCode == http.StatusNotFound {
		return errors.New("no vault answers at this address")
	}
	return fmt.Errorf("the vault answered %s", resp.Status)
}

// Client is a backend.Store kept by a vault, inside a folder of this
// peer's space.
type Client struct {
	link   Link
	signer acn.Signer
	hc     *http.Client
	folder string // "" or "a/b"
}

// Open makes a client for folder of this peer's space on a vault.
func Open(link Link, key *acn.NodeKey, folder string, opts Options) (*Client, error) {
	if key == nil || link.Peer == "" || link.Vault == "" {
		return nil, errors.New("the server is not paired with this vault")
	}
	base, err := CleanURL(link.URL)
	if err != nil {
		return nil, err
	}
	link.URL = base
	folder = strings.Trim(strings.ReplaceAll(folder, "\\", "/"), "/")
	return &Client{
		link:   link,
		signer: acn.Signer{NodeID: link.Peer, ClusterID: link.Vault, Key: key},
		hc:     httpClient(link, opts),
		folder: folder,
	}, nil
}

func (c *Client) full(name string) string {
	if c.folder == "" {
		return name
	}
	return c.folder + "/" + name
}

func (c *Client) do(ctx context.Context, method, op string, q url.Values, body []byte) (*http.Response, error) {
	raw := q.Encode()
	path := BasePath + "/" + op
	req, err := http.NewRequestWithContext(ctx, method, c.link.URL+path+"?"+raw, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	c.signer.Sign(req, acn.SignedTarget(path, raw), body)
	resp, err := c.hc.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("the vault cannot be reached: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		return nil, answerError(resp)
	}
	return resp, nil
}

func (c *Client) json(ctx context.Context, method, op string, q url.Values, body []byte, out any) error {
	resp, err := c.do(ctx, method, op, q, body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if out == nil {
		io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<20)).Decode(out); err != nil {
		return errors.New("the vault gave an answer that is not understood")
	}
	return nil
}

// Space reports what this peer keeps on the vault and may keep.
func (c *Client) Space(ctx context.Context) (Space, error) {
	var sp Space
	err := c.json(ctx, http.MethodGet, "space", url.Values{}, nil, &sp)
	return sp, err
}

// Stat implements backend.Store.
func (c *Client) Stat(ctx context.Context, name string) (backend.Info, error) {
	var wi wireInfo
	if err := c.json(ctx, http.MethodGet, "stat", url.Values{"name": {c.full(name)}}, nil, &wi); err != nil {
		return backend.Info{}, err
	}
	return backend.Info{Name: name, Size: wi.Size, ModTime: wi.ModTime}, nil
}

// List implements backend.Store.
func (c *Client) List(ctx context.Context, prefix string, fn func(backend.Info) error) error {
	after := ""
	strip := ""
	if c.folder != "" {
		strip = c.folder + "/"
	}
	for {
		var page listPage
		if err := c.json(ctx, http.MethodGet, "list", url.Values{"prefix": {strip + prefix}, "after": {after}}, nil, &page); err != nil {
			return err
		}
		for _, wi := range page.Items {
			name, ok := strings.CutPrefix(wi.Name, strip)
			if !ok || !strings.HasPrefix(name, prefix) {
				continue
			}
			if err := fn(backend.Info{Name: name, Size: wi.Size, ModTime: wi.ModTime}); err != nil {
				return err
			}
		}
		if page.Next == "" || page.Next <= after {
			return nil
		}
		after = page.Next
	}
}

// Get implements backend.Store. The object is read a piece at a time.
func (c *Client) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if off < 0 || length < -1 {
		return nil, backend.ErrRange
	}
	r := &chunkReader{ctx: ctx, c: c, name: c.full(name), pos: off, left: length}
	if err := r.fetch(); err != nil {
		return nil, err
	}
	return r, nil
}

type chunkReader struct {
	ctx  context.Context
	c    *Client
	name string
	pos  int64
	left int64 // -1 until the object's size is known
	buf  []byte
	err  error
}

func (r *chunkReader) fetch() error {
	n := int64(ChunkSize)
	if r.left >= 0 && r.left < n {
		n = r.left
	}
	if n == 0 {
		return nil
	}
	resp, err := r.c.do(r.ctx, http.MethodGet, "get", url.Values{"name": {r.name}, "off": {strconv.FormatInt(r.pos, 10)}, "len": {strconv.FormatInt(n, 10)}}, nil)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	size, err := strconv.ParseInt(resp.Header.Get("X-Aroz-Size"), 10, 64)
	if err != nil {
		return errors.New("the vault gave an answer that is not understood")
	}
	if r.left < 0 {
		r.left = size - r.pos
	} else if r.pos+r.left > size {
		return backend.ErrRange
	}
	want := n
	if want > r.left {
		want = r.left
	}
	buf, err := io.ReadAll(io.LimitReader(resp.Body, want+1))
	if err != nil {
		return err
	}
	sum := sha256.Sum256(buf)
	if int64(len(buf)) != want || hex.EncodeToString(sum[:]) != resp.Header.Get(headerSum) {
		return errors.New("a piece of the object arrived damaged from the vault")
	}
	r.buf = buf
	r.pos += int64(len(buf))
	r.left -= int64(len(buf))
	return nil
}

func (r *chunkReader) Read(p []byte) (int, error) {
	for len(r.buf) == 0 {
		if r.err != nil {
			return 0, r.err
		}
		if r.left == 0 {
			return 0, io.EOF
		}
		if err := r.fetch(); err != nil {
			r.err = err
			return 0, err
		}
	}
	n := copy(p, r.buf)
	r.buf = r.buf[n:]
	return n, nil
}

func (r *chunkReader) Close() error { return nil }

// Put implements backend.Store, in pieces of ChunkSize.
func (c *Client) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	if size < 0 {
		// The protocol needs the size first: spool to learn it.
		f, err := os.CreateTemp("", "arozvault-*")
		if err != nil {
			return err
		}
		defer os.Remove(f.Name())
		defer f.Close()
		n, err := io.Copy(f, backend.ContextReader(ctx, r))
		if err != nil {
			return err
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return err
		}
		r, size = f, n
	}
	full := c.full(name)
	id := NewID()
	h := sha256.New()
	buf := make([]byte, ChunkSize)
	var off int64
	for {
		want := size - off
		if want > ChunkSize {
			want = ChunkSize
		}
		n, err := io.ReadFull(r, buf[:want])
		if err != nil && !(want == 0 && err == io.EOF) {
			if errors.Is(err, io.ErrUnexpectedEOF) || err == io.EOF {
				return backend.ErrSizeMismatch
			}
			return err
		}
		h.Write(buf[:n])
		final := off+int64(n) == size
		q := url.Values{"name": {full}, "upload": {id}, "off": {strconv.FormatInt(off, 10)}, "size": {strconv.FormatInt(size, 10)}}
		if final {
			var extra [1]byte
			if m, _ := r.Read(extra[:]); m > 0 {
				return backend.ErrSizeMismatch
			}
			q.Set("sum", hex.EncodeToString(h.Sum(nil)))
		}
		if err := c.json(ctx, http.MethodPost, "put", q, buf[:n], nil); err != nil {
			return err
		}
		off += int64(n)
		if final {
			return nil
		}
	}
}

// Delete implements backend.Store.
func (c *Client) Delete(ctx context.Context, name string) error {
	err := c.json(ctx, http.MethodPost, "delete", url.Values{"name": {c.full(name)}}, nil, nil)
	if errors.Is(err, backend.ErrNotExist) {
		return nil
	}
	return err
}

// Capabilities implements backend.Store. A vault keeps no times a backup
// can rely on, so it holds versioned backups only.
func (c *Client) Capabilities() backend.Capabilities {
	return backend.Capabilities{RangeRead: true}
}

// Close implements backend.Store.
func (c *Client) Close() error {
	c.hc.CloseIdleConnections()
	return nil
}
