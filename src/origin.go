package main

import (
	"fmt"
	"net/http"
	"strings"
	"sync"

	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/security/origin"
)

/*
	Requests of other websites

	Endpoints that act with the login cookie of the browser use this to refuse
	what a page of another origin posts, see mod/security/origin
*/

// originChecker is made on first use, after the flags were parsed
var originChecker = sync.OnceValue(func() *origin.Checker {
	checker, err := origin.NewChecker(strings.Split(*trusted_origins, ","))
	if err != nil {
		logger.PrintAndLog("Security", "Some addresses in -trusted_origins cannot be used", err)
	}
	return checker
})

// requireOwnOrigin answers 403 and returns false when a page of another website
// made the request
func requireOwnOrigin(w http.ResponseWriter, r *http.Request) bool {
	err := originChecker().Check(r)
	if err == nil {
		return true
	}
	logger.PrintAndLog("Security", fmt.Sprintf("Refused a request to %.80q made by a page of %.80q while the server is reached as %.80q. If that page is ArozOS behind a reverse proxy, let the proxy pass the Host header or start ArozOS with -trusted_origins", r.URL.Path, r.Header.Get("Origin"), r.Host), err)
	http.Error(w, "403 Forbidden: "+err.Error(), http.StatusForbidden)
	return false
}
