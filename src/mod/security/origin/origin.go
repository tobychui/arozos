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
// requests of programs that are not browsers.
func (c *Checker) Check(r *http.Request) error {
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
