/*
Package origin tells the requests of ArozOS's own pages from those that a page
of another website makes a browser send.

A browser adds the login cookie to both. SameSite cookies only stop pages of
another site, and every port and subdomain of a host is the same site, so the
web app of a container next to ArozOS is not stopped by them.
*/
package origin

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

// ErrForeign is returned for a request that a page of another origin made.
var ErrForeign = errors.New("the request was made by a page of another website")

// Checker decides which requests may use the login of the browser. It is safe
// for concurrent use.
type Checker struct {
	protection *http.CrossOriginProtection
}

// NewChecker takes the origins that are allowed besides the server's own, like
// "http://nas.example.com:8080". Origins it cannot use are left out and
// reported in the error, the Checker works in any case.
func NewChecker(trusted []string) (*Checker, error) {
	c := &Checker{protection: http.NewCrossOriginProtection()}
	problems := []error{}
	for _, address := range trusted {
		address = strings.TrimSpace(address)
		if address == "" {
			continue
		}
		cleaned, err := normalize(address)
		if err == nil {
			err = c.protection.AddTrustedOrigin(cleaned)
		}
		if err != nil {
			problems = append(problems, err)
		}
	}
	return c, errors.Join(problems...)
}

// normalize writes an origin the way browsers do in the Origin header
func normalize(address string) (string, error) {
	u, err := url.Parse(strings.TrimSuffix(address, "/"))
	if err != nil {
		return "", fmt.Errorf("invalid origin %q: %w", address, err)
	}
	u.Scheme = strings.ToLower(u.Scheme)
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("invalid origin %q: it has to start with http:// or https://", address)
	}
	if u.User != nil {
		return "", fmt.Errorf("invalid origin %q: a login is not part of it", address)
	}
	u.Host = strings.ToLower(u.Host)
	if (u.Scheme == "http" && u.Port() == "80") || (u.Scheme == "https" && u.Port() == "443") {
		u.Host = strings.TrimSuffix(u.Host, ":"+u.Port())
	}
	return u.String(), nil
}

// Check returns ErrForeign when a page of another origin made the request.
// GET, HEAD and OPTIONS pass, as links from elsewhere have to work, and so do
// requests of programs that are not browsers. Opening a WebSocket is a GET that
// links cannot make, so that is checked too.
func (c *Checker) Check(r *http.Request) error {
	if isWebSocket(r) {
		r = asPost(r)
	}
	if c.protection.Check(r) == nil {
		return nil
	}
	//Over plain HTTP browsers send only the Origin, to be compared with the
	//Host. A reverse proxy may have replaced that and kept the address the
	//browser used in X-Forwarded-Host, which no page can set on a request to
	//another origin.
	if r.Header.Get("Sec-Fetch-Site") == "" {
		forwarded, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Host"), ",")
		forwarded = strings.TrimSpace(forwarded)
		from, err := url.Parse(r.Header.Get("Origin"))
		if err == nil && from.Host != "" && strings.EqualFold(from.Host, forwarded) {
			return nil
		}
	}
	return ErrForeign
}

func isWebSocket(r *http.Request) bool {
	return strings.Contains(strings.ToLower(r.Header.Get("Upgrade")), "websocket")
}

// asPost returns the handshake of a WebSocket as a request that needs a check.
// Browsers always send the Origin with it. What they say in Sec-Fetch-Site
// compares ws:// with http:// in some versions, so only a yes is kept.
func asPost(r *http.Request) *http.Request {
	r = r.WithContext(r.Context())
	r.Method = http.MethodPost
	if r.Header.Get("Sec-Fetch-Site") != "same-origin" {
		r.Header = r.Header.Clone()
		r.Header.Del("Sec-Fetch-Site")
	}
	return r
}

/*
	The rules of this server

	The permission router and the few endpoints outside of it share one Checker.
	Until SetTrusted is called it only knows the server's own origin.
*/

var (
	shared   atomic.Pointer[Checker]
	lastNote atomic.Int64
)

// Seconds between two notes in the system log, as anybody can cause them
const noteInterval = 5

func init() {
	checker, _ := NewChecker(nil)
	shared.Store(checker)
}

// SetTrusted sets the origins that are allowed besides the server's own. The
// ones it cannot use are left out and reported in the error.
func SetTrusted(addresses []string) error {
	checker, err := NewChecker(addresses)
	shared.Store(checker)
	return err
}

// RequireOwn answers 403 and returns false when a page of another website made
// the request.
func RequireOwn(w http.ResponseWriter, r *http.Request) bool {
	err := shared.Load().Check(r)
	if err == nil {
		return true
	}
	now, last := time.Now().Unix(), lastNote.Load()
	if now-last >= noteInterval && lastNote.CompareAndSwap(last, now) {
		logger.PrintAndLog("Security", fmt.Sprintf("Refused a request to %.80q made by a page of %.80q while the server is reached as %.80q. If that page is ArozOS behind a reverse proxy, let the proxy pass the Host header or start ArozOS with -trusted_origins", r.URL.Path, r.Header.Get("Origin"), r.Host), err)
	}
	http.Error(w, "403 Forbidden: "+err.Error(), http.StatusForbidden)
	return false
}

// Guard puts RequireOwn in front of an endpoint that is not registered through
// the permission router, which does this by itself.
func Guard(handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if RequireOwn(w, r) {
			handler(w, r)
		}
	}
}
